import type Database from 'better-sqlite3';
import { basename } from 'node:path';
import {
  USAGE_OTHER_MODEL_KEY,
  USAGE_UNRECORDED_MODEL_KEY,
  computeCacheHitStats,
  describeUsageModel,
  normalizeTurnUsageModel,
  resolveSessionTitle,
  summarizeFirstPromptTitle,
  type SessionUsageDetail,
  type SessionUsageTurn,
  type TurnUsageRecord,
  type UsageBreakdown,
  type UsageBreakdownChild,
  type UsageBreakdownGroup,
  type UsageBreakdownItem,
  type UsageBreakdownModelMixItem,
  type UsageCompositionSlice,
  type UsageDailyPoint,
  type UsageDimension,
  type UsageEfficiencyRow,
  type UsageGranularity,
  type UsageInsights,
  type UsageInsightsQuery,
  type UsageLatency,
  type UsageQueryFilter,
  type UsageRepository,
  type UsageSeries,
  type UsageSliceBase,
  type UsageSummary,
  type UsageTotals
} from '@agent-dock/agent-dock-shared';

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function normalizeUsageDateBound(raw: string | undefined, endOfDay: boolean): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const match = DATE_ONLY_RE.exec(trimmed);
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]) - 1;
    const day = Number(match[3]);
    const date = endOfDay
      ? new Date(year, month, day, 23, 59, 59, 999)
      : new Date(year, month, day, 0, 0, 0, 0);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
  }
  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
}

export function computeTps(outputTokens: number, generationMs: number | null | undefined): number | null {
  if (!generationMs || !Number.isFinite(generationMs) || generationMs <= 0) return null;
  const generated = Math.max(0, outputTokens);
  if (generated <= 0) return null;
  return Math.round((generated / (generationMs / 1000)) * 10) / 10;
}

export function computePercentile(sortedAsc: readonly number[], p: number): number | null {
  if (!sortedAsc.length) return null;
  const idx = Math.max(0, Math.min(sortedAsc.length - 1, Math.floor((sortedAsc.length - 1) * p)));
  const val = sortedAsc[idx];
  return typeof val === 'number' && Number.isFinite(val) ? Math.round(val) : null;
}

function buildLatency(sortedTtft: readonly number[], totalDurationMs: number, durationCount: number): UsageLatency {
  return {
    ttftP50Ms: computePercentile(sortedTtft, 0.5),
    ttftP90Ms: computePercentile(sortedTtft, 0.9),
    avgDurationMs: durationCount > 0 && totalDurationMs > 0 ? Math.round(totalDurationMs / durationCount) : null
  };
}

type AggRow = {
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  thought_tokens: number | null;
  total_tokens: number | null;
  total_input_tokens: number | null;
  cost_usd: number | null;
  turn_count: number | null;
  session_count: number | null;
  total_generation_ms: number | null;
  total_duration_ms: number | null;
  duration_count: number | null;
  gen_output_tokens: number | null;
};

type MutableAgg = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  thoughtTokens: number;
  totalTokens: number;
  totalInputTokens: number;
  costUsd: number;
  turnCount: number;
  sessionCount: number;
  totalGenerationMs: number;
  totalDurationMs: number;
  durationCount: number;
  genOutputTokens: number;
};

function createEmptyMutableAgg(): MutableAgg {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    thoughtTokens: 0,
    totalTokens: 0,
    totalInputTokens: 0,
    costUsd: 0,
    turnCount: 0,
    sessionCount: 0,
    totalGenerationMs: 0,
    totalDurationMs: 0,
    durationCount: 0,
    genOutputTokens: 0
  };
}

function addAggRow(target: MutableAgg, row: AggRow): void {
  target.inputTokens += Number(row.input_tokens ?? 0);
  target.outputTokens += Number(row.output_tokens ?? 0);
  target.cacheReadTokens += Number(row.cache_read_tokens ?? 0);
  target.cacheWriteTokens += Number(row.cache_write_tokens ?? 0);
  target.thoughtTokens += Number(row.thought_tokens ?? 0);
  target.totalTokens += Number(row.total_tokens ?? 0);
  target.totalInputTokens += Number(row.total_input_tokens ?? 0);
  target.costUsd += Number(row.cost_usd ?? 0);
  target.turnCount += Number(row.turn_count ?? 0);
  target.sessionCount += Number(row.session_count ?? 0);
  target.totalGenerationMs += Number(row.total_generation_ms ?? 0);
  target.totalDurationMs += Number(row.total_duration_ms ?? 0);
  target.durationCount += Number(row.duration_count ?? 0);
  target.genOutputTokens += Number(row.gen_output_tokens ?? 0);
}

function mutableToTotals(agg: MutableAgg, sortedTtft: readonly number[] = [], sessionCountOverride?: number): UsageTotals & UsageLatency {
  const cacheStats = computeCacheHitStats({
    inputTokens: agg.inputTokens,
    outputTokens: agg.outputTokens,
    cacheReadTokens: agg.cacheReadTokens,
    cacheWriteTokens: agg.cacheWriteTokens,
    thoughtTokens: agg.thoughtTokens,
    totalTokens: agg.totalTokens,
    totalInputTokens: agg.totalInputTokens > 0 ? agg.totalInputTokens : undefined
  });
  const costUsd = Math.round(agg.costUsd * 1_000_000) / 1_000_000;
  const avgTps = computeTps(agg.genOutputTokens, agg.totalGenerationMs);
  const latency = buildLatency(sortedTtft, agg.totalDurationMs, agg.durationCount);
  return {
    inputTokens: agg.inputTokens,
    outputTokens: agg.outputTokens,
    cacheReadTokens: agg.cacheReadTokens,
    cacheWriteTokens: agg.cacheWriteTokens,
    thoughtTokens: agg.thoughtTokens,
    totalTokens: agg.totalTokens,
    totalInputTokens: cacheStats.totalInputTokens,
    cacheHitRate: cacheStats.rate,
    costUsd,
    turnCount: agg.turnCount,
    sessionCount: sessionCountOverride ?? agg.sessionCount,
    totalGenerationMs: agg.totalGenerationMs,
    totalDurationMs: agg.totalDurationMs,
    avgTps,
    ...latency
  };
}

function rowToTotals(row: AggRow | undefined, sortedTtft: readonly number[] = []): UsageTotals & UsageLatency {
  const m = createEmptyMutableAgg();
  if (row) addAggRow(m, row);
  return mutableToTotals(m, sortedTtft);
}

/**
 * 按单轮口径（分离式 vs 包含式）归一化总输入 token 数后再聚合：
 * - 分离式（ACP / Claude / Antigravity / Kimi / OMP / Pi 等）：input + cache_read + cache_write
 * - 包含式（Codex / Trae / Grok / Qwen Sidecar 等 input 已含 cache_read）：input 或 input + cache_write
 */
const NORMALIZED_ROW_INPUT_SQL = `
  CASE
    WHEN u.cache_read_tokens > 0
      AND u.input_tokens >= u.cache_read_tokens
      AND u.total_tokens > 0
      AND MIN(
        ABS(u.total_tokens - (u.input_tokens + u.output_tokens + u.cache_write_tokens)),
        ABS(u.total_tokens - (u.input_tokens + u.output_tokens + u.cache_write_tokens + u.thought_tokens)),
        ABS(u.total_tokens - (u.input_tokens + u.output_tokens)),
        ABS(u.total_tokens - (u.input_tokens + u.output_tokens + u.thought_tokens))
      ) < MIN(
        ABS(u.total_tokens - (u.input_tokens + u.output_tokens + u.cache_read_tokens + u.cache_write_tokens)),
        ABS(u.total_tokens - (u.input_tokens + u.output_tokens + u.cache_read_tokens + u.cache_write_tokens + u.thought_tokens))
      )
    THEN
      CASE
        WHEN u.cache_write_tokens > 0
          AND u.input_tokens >= u.cache_read_tokens + u.cache_write_tokens
          AND MIN(
            ABS(u.total_tokens - (u.input_tokens + u.output_tokens)),
            ABS(u.total_tokens - (u.input_tokens + u.output_tokens + u.thought_tokens))
          ) < MIN(
            ABS(u.total_tokens - (u.input_tokens + u.output_tokens + u.cache_write_tokens)),
            ABS(u.total_tokens - (u.input_tokens + u.output_tokens + u.cache_write_tokens + u.thought_tokens))
          )
        THEN u.input_tokens
        ELSE u.input_tokens + u.cache_write_tokens
      END
    ELSE u.input_tokens + u.cache_read_tokens + u.cache_write_tokens
  END
`;

const AGG_COLUMNS = `
  COALESCE(SUM(u.input_tokens), 0) AS input_tokens,
  COALESCE(SUM(u.output_tokens), 0) AS output_tokens,
  COALESCE(SUM(u.cache_read_tokens), 0) AS cache_read_tokens,
  COALESCE(SUM(u.cache_write_tokens), 0) AS cache_write_tokens,
  COALESCE(SUM(u.thought_tokens), 0) AS thought_tokens,
  COALESCE(SUM(u.total_tokens), 0) AS total_tokens,
  COALESCE(SUM(${NORMALIZED_ROW_INPUT_SQL}), 0) AS total_input_tokens,
  COALESCE(SUM(COALESCE(u.cost_usd, 0)), 0) AS cost_usd,
  COUNT(*) AS turn_count,
  COUNT(DISTINCT u.session_id) AS session_count,
  COALESCE(SUM(CASE WHEN u.generation_ms > 0 THEN u.generation_ms ELSE 0 END), 0) AS total_generation_ms,
  COALESCE(SUM(CASE WHEN u.duration_ms > 0 THEN u.duration_ms ELSE 0 END), 0) AS total_duration_ms,
  COALESCE(SUM(CASE WHEN u.duration_ms > 0 THEN 1 ELSE 0 END), 0) AS duration_count,
  COALESCE(SUM(CASE WHEN u.generation_ms > 0 THEN u.output_tokens ELSE 0 END), 0) AS gen_output_tokens
`;

function resolveMatchingRawModelsForKey(sqlite: Database.Database, targetKey: string): {
  includeNullOrEmpty: boolean;
  rawMatches: string[];
} {
  const normalizedTarget = targetKey.trim().toLowerCase();
  const isUnrecorded = normalizedTarget === USAGE_UNRECORDED_MODEL_KEY || normalizedTarget === '__unresolved__';
  const distinctRows = sqlite.prepare(
    "SELECT DISTINCT model FROM turn_usage WHERE model IS NOT NULL AND TRIM(model) != ''"
  ).all() as Array<{ model: string }>;

  const rawMatches: string[] = [];
  for (const row of distinctRows) {
    const info = describeUsageModel(row.model);
    if (isUnrecorded ? info.unrecorded : (!info.unrecorded && info.key === normalizedTarget)) {
      rawMatches.push(row.model);
    }
  }
  return { includeNullOrEmpty: isUnrecorded, rawMatches };
}

function buildFilterWhere(sqlite: Database.Database, filter: UsageQueryFilter | undefined) {
  const clauses: string[] = [];
  const params: unknown[] = [];
  const fromIso = normalizeUsageDateBound(filter?.from, false);
  const toIso = normalizeUsageDateBound(filter?.to, true);
  if (fromIso) { clauses.push('u.created_at >= ?'); params.push(fromIso); }
  if (toIso) { clauses.push('u.created_at <= ?'); params.push(toIso); }
  if (filter?.agentId?.trim()) { clauses.push('u.agent_id = ?'); params.push(filter.agentId.trim()); }
  if (filter?.sessionId?.trim()) { clauses.push('u.session_id = ?'); params.push(filter.sessionId.trim()); }
  if (filter?.model?.trim()) {
    const rawModel = filter.model.trim();
    if (rawModel === USAGE_UNRECORDED_MODEL_KEY || rawModel === '__unresolved__') {
      const { rawMatches } = resolveMatchingRawModelsForKey(sqlite, USAGE_UNRECORDED_MODEL_KEY);
      if (rawMatches.length) {
        clauses.push(`(u.model IS NULL OR TRIM(u.model) = '' OR u.model IN (${rawMatches.map(() => '?').join(',')}))`);
        params.push(...rawMatches);
      } else {
        clauses.push("(u.model IS NULL OR TRIM(u.model) = '')");
      }
    } else {
      clauses.push('u.model = ?');
      params.push(rawModel);
    }
  }
  if (filter?.modelKey?.trim()) {
    const { includeNullOrEmpty, rawMatches } = resolveMatchingRawModelsForKey(sqlite, filter.modelKey);
    if (includeNullOrEmpty) {
      if (rawMatches.length) {
        clauses.push(`(u.model IS NULL OR TRIM(u.model) = '' OR u.model IN (${rawMatches.map(() => '?').join(',')}))`);
        params.push(...rawMatches);
      } else {
        clauses.push("(u.model IS NULL OR TRIM(u.model) = '')");
      }
    } else if (rawMatches.length) {
      clauses.push(`u.model IN (${rawMatches.map(() => '?').join(',')})`);
      params.push(...rawMatches);
    } else {
      clauses.push('1 = 0');
    }
  }
  if (filter?.project?.trim()) {
    const project = filter.project.trim();
    clauses.push('(u.cwd = ? OR EXISTS (SELECT 1 FROM projects p WHERE p.cwd = u.cwd AND p.name = ?))');
    params.push(project, project);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  return { where, params, fromIso, toIso };
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function formatLocalDate(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function formatLocalHourBucket(d: Date): string {
  return `${formatLocalDate(d)} ${pad2(d.getHours())}:00`;
}

function formatLocalMonthBucket(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
}

function startOfLocalWeekMonday(d: Date): Date {
  const copy = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0);
  const day = copy.getDay(); // 0=Sun, 1=Mon...
  const diff = (day + 6) % 7;
  copy.setDate(copy.getDate() - diff);
  return copy;
}

function generateContinuousBuckets(startDate: Date, endDate: Date, granularity: UsageGranularity): string[] {
  const buckets: string[] = [];
  if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime()) || startDate.getTime() > endDate.getTime()) {
    return buckets;
  }

  if (granularity === 'hour') {
    const cursor = new Date(startDate.getFullYear(), startDate.getMonth(), startDate.getDate(), startDate.getHours(), 0, 0, 0);
    const limitMs = new Date(endDate.getFullYear(), endDate.getMonth(), endDate.getDate(), endDate.getHours(), 0, 0, 0).getTime();
    let guard = 0;
    while (cursor.getTime() <= limitMs && guard < 1000) {
      buckets.push(formatLocalHourBucket(cursor));
      cursor.setHours(cursor.getHours() + 1);
      guard += 1;
    }
    return buckets;
  }

  if (granularity === 'day') {
    const cursor = new Date(startDate.getFullYear(), startDate.getMonth(), startDate.getDate(), 0, 0, 0, 0);
    const limitMs = new Date(endDate.getFullYear(), endDate.getMonth(), endDate.getDate(), 0, 0, 0, 0).getTime();
    let guard = 0;
    while (cursor.getTime() <= limitMs && guard < 2000) {
      buckets.push(formatLocalDate(cursor));
      cursor.setDate(cursor.getDate() + 1);
      guard += 1;
    }
    return buckets;
  }

  if (granularity === 'week') {
    const cursor = startOfLocalWeekMonday(startDate);
    const limitMs = startOfLocalWeekMonday(endDate).getTime();
    let guard = 0;
    while (cursor.getTime() <= limitMs && guard < 1000) {
      buckets.push(formatLocalDate(cursor));
      cursor.setDate(cursor.getDate() + 7);
      guard += 1;
    }
    return buckets;
  }

  const cursor = new Date(startDate.getFullYear(), startDate.getMonth(), 1, 0, 0, 0, 0);
  const limitMs = new Date(endDate.getFullYear(), endDate.getMonth(), 1, 0, 0, 0, 0).getTime();
  let guard = 0;
  while (cursor.getTime() <= limitMs && guard < 600) {
    buckets.push(formatLocalMonthBucket(cursor));
    cursor.setMonth(cursor.getMonth() + 1);
    guard += 1;
  }
  return buckets;
}

function resolveAutoGranularity(spanDays: number): UsageGranularity {
  if (spanDays <= 2) return 'hour';
  if (spanDays <= 62) return 'day';
  if (spanDays <= 400) return 'week';
  return 'month';
}

function bucketSqlExpr(granularity: UsageGranularity): string {
  switch (granularity) {
    case 'hour':
      return "strftime('%Y-%m-%d %H:00', u.created_at, 'localtime')";
    case 'day':
      return "date(u.created_at, 'localtime')";
    case 'week':
      return "date(u.created_at, 'localtime', 'weekday 0', '-6 days')";
    case 'month':
      return "strftime('%Y-%m', u.created_at, 'localtime')";
  }
}

interface RankableItem extends UsageSliceBase {
  totalTokens: number;
  turnCount: number;
}

interface RankAndMergeResult<T extends RankableItem> {
  kept: T[];
  otherMembers: T[];
  unrecorded?: T;
}

/**
 * 统一 Top N 合并算法（composition / series / efficiency 共用，保证三处「其他」成员完全一致）：
 * - 若排除未记录项后常规条目 <= top + 1，则全部保留（不造仅有 1 项的「其他」）
 * - 否则保留前 top 项，剩余归入 otherMembers
 * - 未记录项单独拆出，按 pinUnrecordedLast 固定排在末尾
 */
function rankAndMerge<T extends RankableItem>(
  items: readonly T[],
  top: number,
  options: { pinUnrecordedLast?: boolean } = {}
): RankAndMergeResult<T> {
  const safeTop = Math.max(1, Math.round(top));
  let unrecorded: T | undefined;
  const normal: T[] = [];

  for (const item of items) {
    if (item.kind === 'unrecorded') {
      unrecorded = item;
    } else {
      normal.push(item);
    }
  }

  normal.sort((a, b) => (b.totalTokens - a.totalTokens) || a.key.localeCompare(b.key));

  let kept: T[];
  let otherMembers: T[];
  if (normal.length <= safeTop + 1) {
    kept = normal;
    otherMembers = [];
  } else {
    kept = normal.slice(0, safeTop);
    otherMembers = normal.slice(safeTop);
  }

  if (!options.pinUnrecordedLast && unrecorded) {
    kept = [...kept, unrecorded].sort((a, b) => (b.totalTokens - a.totalTokens) || a.key.localeCompare(b.key));
    unrecorded = undefined;
  }

  return { kept, otherMembers, ...(unrecorded ? { unrecorded } : {}) };
}

export function initUsageSchema(sqlite: Database.Database) {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS turn_usage (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      task_id TEXT,
      request_id TEXT,
      agent_id TEXT NOT NULL,
      cwd TEXT NOT NULL,
      model TEXT,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      thought_tokens INTEGER NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL,
      duration_ms INTEGER,
      generation_ms INTEGER,
      ttft_ms INTEGER,
      source TEXT NOT NULL DEFAULT 'acp',
      created_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS turn_usage_session_request ON turn_usage(session_id, request_id) WHERE request_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS turn_usage_created_at ON turn_usage(created_at);
    CREATE INDEX IF NOT EXISTS turn_usage_session_id ON turn_usage(session_id, created_at);
    CREATE INDEX IF NOT EXISTS turn_usage_agent_id ON turn_usage(agent_id, created_at);
    CREATE INDEX IF NOT EXISTS turn_usage_cwd ON turn_usage(cwd, created_at);
    CREATE INDEX IF NOT EXISTS turn_usage_model ON turn_usage(model, created_at);
  `);
}

function summarizePrompt(prompt: string | null | undefined): string | undefined {
  const cleaned = summarizeFirstPromptTitle(prompt, 60);
  return cleaned || undefined;
}

function loadAgentNames(sqlite: Database.Database): Map<string, string> {
  const agentNames = new Map<string, string>();
  for (const a of sqlite.prepare('SELECT id, json FROM agent_configs').all() as Array<{ id: string; json: string }>) {
    try {
      const parsed = JSON.parse(a.json) as { name?: string };
      const name = parsed.name?.trim();
      if (name) agentNames.set(a.id, name);
    } catch { /* ignore malformed */ }
  }
  return agentNames;
}

function loadProjectNames(sqlite: Database.Database): Map<string, string> {
  const projectNames = new Map<string, string>();
  for (const p of sqlite.prepare('SELECT cwd, name FROM projects').all() as Array<{ cwd: string; name: string }>) {
    if (p.name?.trim()) projectNames.set(p.cwd, p.name.trim());
  }
  return projectNames;
}

function querySortedTtft(sqlite: Database.Database, where: string, params: readonly unknown[]): number[] {
  const clause = where ? `${where} AND u.ttft_ms IS NOT NULL AND u.ttft_ms >= 0` : 'WHERE u.ttft_ms IS NOT NULL AND u.ttft_ms >= 0';
  const rows = sqlite.prepare(`SELECT u.ttft_ms AS ttft_ms FROM turn_usage u ${clause} ORDER BY u.ttft_ms ASC`).all(...params) as Array<{ ttft_ms: number }>;
  return rows.map(r => r.ttft_ms);
}

function queryGroupedTtft(
  sqlite: Database.Database,
  groupCol: string,
  where: string,
  params: readonly unknown[]
): Map<string, number[]> {
  const clause = where ? `${where} AND u.ttft_ms IS NOT NULL AND u.ttft_ms >= 0` : 'WHERE u.ttft_ms IS NOT NULL AND u.ttft_ms >= 0';
  const rows = sqlite.prepare(`
    SELECT ${groupCol} AS gkey, u.ttft_ms AS ttft_ms
    FROM turn_usage u
    ${clause}
    ORDER BY u.ttft_ms ASC
  `).all(...params) as Array<{ gkey: string | null; ttft_ms: number }>;
  const map = new Map<string, number[]>();
  for (const row of rows) {
    const key = row.gkey ?? '';
    let arr = map.get(key);
    if (!arr) {
      arr = [];
      map.set(key, arr);
    }
    arr.push(row.ttft_ms);
  }
  return map;
}

function mergeSortedNumbers(arrays: readonly (readonly number[])[]): number[] {
  const merged: number[] = [];
  for (const arr of arrays) {
    for (const val of arr) merged.push(val);
  }
  merged.sort((a, b) => a - b);
  return merged;
}

export function createUsageRepository(sqlite: Database.Database): UsageRepository {
  initUsageSchema(sqlite);

  const insertWithRequestUpsertStmt = sqlite.prepare(`
    INSERT INTO turn_usage (
      id, session_id, task_id, request_id, agent_id, cwd, model,
      input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, thought_tokens, total_tokens,
      cost_usd, duration_ms, generation_ms, ttft_ms, source, created_at
    ) VALUES (
      @id, @sessionId, @taskId, @requestId, @agentId, @cwd, @model,
      @inputTokens, @outputTokens, @cacheReadTokens, @cacheWriteTokens, @thoughtTokens, @totalTokens,
      @costUsd, @durationMs, @generationMs, @ttftMs, @source, @createdAt
    )
    ON CONFLICT(session_id, request_id) WHERE request_id IS NOT NULL DO UPDATE
      SET model = excluded.model
      WHERE (turn_usage.model IS NULL OR TRIM(turn_usage.model) = '')
        AND excluded.model IS NOT NULL
        AND TRIM(excluded.model) != ''
  `);

  const insertIgnoreStmt = sqlite.prepare(`
    INSERT OR IGNORE INTO turn_usage (
      id, session_id, task_id, request_id, agent_id, cwd, model,
      input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, thought_tokens, total_tokens,
      cost_usd, duration_ms, generation_ms, ttft_ms, source, created_at
    ) VALUES (
      @id, @sessionId, @taskId, @requestId, @agentId, @cwd, @model,
      @inputTokens, @outputTokens, @cacheReadTokens, @cacheWriteTokens, @thoughtTokens, @totalTokens,
      @costUsd, @durationMs, @generationMs, @ttftMs, @source, @createdAt
    )
  `);

  const backfillSessionModelStmt = sqlite.prepare(`
    UPDATE turn_usage
    SET model = ?
    WHERE session_id = ?
      AND (model IS NULL OR TRIM(model) = '')
  `);

  function computeModelCompositionData(
    where: string,
    params: readonly unknown[],
    agentNames: Map<string, string>
  ) {
    const rawRows = sqlite.prepare(`
      SELECT u.agent_id AS agent_id,
             NULLIF(TRIM(u.model), '') AS raw_model,
             MAX(u.created_at) AS last_active_at,
             ${AGG_COLUMNS}
      FROM turn_usage u
      ${where}
      GROUP BY u.agent_id, raw_model
    `).all(...params) as Array<AggRow & { agent_id: string; raw_model: string | null; last_active_at: string }>;

    const sessionPairs = sqlite.prepare(`
      SELECT DISTINCT u.session_id AS session_id, NULLIF(TRIM(u.model), '') AS raw_model
      FROM turn_usage u
      ${where}
    `).all(...params) as Array<{ session_id: string; raw_model: string | null }>;

    const sessionsByModelKey = new Map<string, Set<string>>();
    for (const pair of sessionPairs) {
      const id = describeUsageModel(pair.raw_model);
      let set = sessionsByModelKey.get(id.key);
      if (!set) {
        set = new Set();
        sessionsByModelKey.set(id.key, set);
      }
      set.add(pair.session_id);
    }

    const ttftRowsClause = where ? `${where} AND u.ttft_ms IS NOT NULL AND u.ttft_ms >= 0` : 'WHERE u.ttft_ms IS NOT NULL AND u.ttft_ms >= 0';
    const ttftRows = sqlite.prepare(`
      SELECT u.agent_id AS agent_id, NULLIF(TRIM(u.model), '') AS raw_model, u.ttft_ms AS ttft_ms
      FROM turn_usage u
      ${ttftRowsClause}
      ORDER BY u.ttft_ms ASC
    `).all(...params) as Array<{ agent_id: string; raw_model: string | null; ttft_ms: number }>;

    const ttftByModelKey = new Map<string, number[]>();
    const ttftByChildKey = new Map<string, number[]>();
    for (const row of ttftRows) {
      const id = describeUsageModel(row.raw_model);
      let modelArr = ttftByModelKey.get(id.key);
      if (!modelArr) {
        modelArr = [];
        ttftByModelKey.set(id.key, modelArr);
      }
      modelArr.push(row.ttft_ms);

      const childKey = id.unrecorded
        ? `${id.key}::${row.agent_id}`
        : `${id.key}::${id.route ?? ''}::${row.agent_id}`;
      let childArr = ttftByChildKey.get(childKey);
      if (!childArr) {
        childArr = [];
        ttftByChildKey.set(childKey, childArr);
      }
      childArr.push(row.ttft_ms);
    }

    type ChildBucket = {
      key: string;
      route?: string;
      agentId: string;
      agentLabel: string;
      rawModel?: string | null;
      variant?: string;
      agg: MutableAgg;
      sessions: Set<string>;
    };

    type ModelGroup = {
      key: string;
      label: string;
      unrecorded: boolean;
      agg: MutableAgg;
      lastActiveAt: string;
      rawModels: Set<string>;
      routes: Set<string>;
      agentTokens: Map<string, number>;
      children: Map<string, ChildBucket>;
    };

    const groups = new Map<string, ModelGroup>();

    for (const row of rawRows) {
      const id = describeUsageModel(row.raw_model);
      let group = groups.get(id.key);
      if (!group) {
        group = {
          key: id.key,
          label: id.label,
          unrecorded: id.unrecorded,
          agg: createEmptyMutableAgg(),
          lastActiveAt: row.last_active_at,
          rawModels: new Set(),
          routes: new Set(),
          agentTokens: new Map(),
          children: new Map()
        };
        groups.set(id.key, group);
      }
      addAggRow(group.agg, row);
      if (row.last_active_at > group.lastActiveAt) group.lastActiveAt = row.last_active_at;
      if (id.raw) group.rawModels.add(id.raw);
      if (id.route) group.routes.add(id.route);
      group.agentTokens.set(row.agent_id, (group.agentTokens.get(row.agent_id) ?? 0) + Number(row.total_tokens ?? 0));

      const agentLabel = agentNames.get(row.agent_id) || row.agent_id;
      const childKey = id.unrecorded
        ? `${id.key}::${row.agent_id}`
        : `${id.key}::${id.route ?? ''}::${row.agent_id}`;
      let child = group.children.get(childKey);
      if (!child) {
        child = {
          key: childKey,
          ...(id.route ? { route: id.route } : {}),
          agentId: row.agent_id,
          agentLabel,
          ...(id.raw ? { rawModel: id.raw } : {}),
          ...(id.variant ? { variant: id.variant } : {}),
          agg: createEmptyMutableAgg(),
          sessions: new Set()
        };
        group.children.set(childKey, child);
      }
      addAggRow(child.agg, row);
      if (!child.variant && id.variant) child.variant = id.variant;
    }

    const items = [...groups.values()].map(group => {
      const agents = [...group.agentTokens.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([agentId, totalTokens]) => ({
          agentId,
          label: agentNames.get(agentId) || agentId,
          totalTokens
        }));
      const rawModels = [...group.rawModels].sort();
      const routes = [...group.routes].sort();
      const children: UsageBreakdownChild[] = [...group.children.values()]
        .sort((a, b) => b.agg.totalTokens - a.agg.totalTokens || a.agentLabel.localeCompare(b.agentLabel))
        .map(child => {
          const childLabel = group.unrecorded
            ? child.agentLabel
            : child.route
              ? `${child.route} · ${child.agentLabel}`
              : child.agentLabel;
          return {
            key: child.key,
            label: childLabel,
            ...(child.route ? { route: child.route } : {}),
            agentId: child.agentId,
            agentLabel: child.agentLabel,
            ...(child.rawModel ? { rawModel: child.rawModel } : {}),
            ...(child.variant ? { variant: child.variant } : {}),
            totals: mutableToTotals(child.agg, ttftByChildKey.get(child.key) ?? [])
          };
        });

      const totals = mutableToTotals(
        group.agg,
        ttftByModelKey.get(group.key) ?? [],
        sessionsByModelKey.get(group.key)?.size ?? group.agg.sessionCount
      );
      const primaryAgent = agents[0];
      const sublabel = group.unrecorded
        ? agents.map(a => a.label).join('、')
        : agents.length === 1
          ? (routes.length === 1 ? `${routes[0]} · ${primaryAgent!.label}` : primaryAgent!.label)
          : `${primaryAgent?.label ?? ''} · ${agents.length} Agents`;

      return {
        key: group.key,
        modelKey: group.key,
        label: group.label,
        sublabel,
        kind: (group.unrecorded ? 'unrecorded' : 'item') as 'item' | 'unrecorded',
        unrecorded: group.unrecorded,
        rawModels,
        routes,
        agents,
        children,
        ...(agents.length === 1 ? { agentId: agents[0]!.agentId } : {}),
        ...(!group.unrecorded && rawModels.length === 1 ? { model: rawModels[0] } : {}),
        lastActiveAt: group.lastActiveAt,
        totals,
        ttftValues: ttftByModelKey.get(group.key) ?? [],
        agg: group.agg
      };
    });

    items.sort((a, b) => (b.totals.totalTokens - a.totals.totalTokens) || a.key.localeCompare(b.key));
    return items;
  }

  return {
    async save(record: TurnUsageRecord): Promise<boolean> {
      const normalizedModel = normalizeTurnUsageModel(record.model) ?? null;
      const payload = {
        id: record.id,
        sessionId: record.sessionId,
        taskId: record.taskId ?? null,
        requestId: record.requestId ?? null,
        agentId: record.agentId,
        cwd: record.cwd,
        model: normalizedModel,
        inputTokens: Math.max(0, Math.round(record.inputTokens)),
        outputTokens: Math.max(0, Math.round(record.outputTokens)),
        cacheReadTokens: Math.max(0, Math.round(record.cacheReadTokens)),
        cacheWriteTokens: Math.max(0, Math.round(record.cacheWriteTokens)),
        thoughtTokens: Math.max(0, Math.round(record.thoughtTokens)),
        totalTokens: Math.max(0, Math.round(record.totalTokens)),
        costUsd: typeof record.costUsd === 'number' && Number.isFinite(record.costUsd) ? record.costUsd : null,
        durationMs: typeof record.durationMs === 'number' && Number.isFinite(record.durationMs) ? Math.max(0, Math.round(record.durationMs)) : null,
        generationMs: typeof record.generationMs === 'number' && Number.isFinite(record.generationMs) ? Math.max(0, Math.round(record.generationMs)) : null,
        ttftMs: typeof record.ttftMs === 'number' && Number.isFinite(record.ttftMs) ? Math.max(0, Math.round(record.ttftMs)) : null,
        source: record.source || 'acp',
        createdAt: record.createdAt
      };
      const stmt = payload.requestId ? insertWithRequestUpsertStmt : insertIgnoreStmt;
      const info = stmt.run(payload);
      return info.changes === 1;
    },

    async backfillSessionModel(sessionId: string, model: string): Promise<number> {
      const normalized = normalizeTurnUsageModel(model);
      if (!normalized || !sessionId.trim()) return 0;
      const info = backfillSessionModelStmt.run(normalized, sessionId.trim());
      return Number(info.changes ?? 0);
    },

    async listSessionIdsWithMissingModel(): Promise<string[]> {
      const rows = sqlite.prepare(
        "SELECT DISTINCT session_id FROM turn_usage WHERE model IS NULL OR TRIM(model) = ''"
      ).all() as Array<{ session_id: string }>;
      return rows.map(r => r.session_id);
    },

    async getSessionUsage(sessionId: string): Promise<SessionUsageDetail> {
      const session = sqlite.prepare('SELECT agent_id, cwd, model FROM sessions WHERE id = ?').get(sessionId) as
        | { agent_id: string; cwd: string; model: string | null }
        | undefined;
      const agg = sqlite.prepare(`SELECT ${AGG_COLUMNS} FROM turn_usage u WHERE u.session_id = ?`).get(sessionId) as AggRow | undefined;
      const rows = sqlite.prepare(`
        SELECT id, task_id, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
               thought_tokens, total_tokens, cost_usd, duration_ms, generation_ms, ttft_ms, created_at
        FROM turn_usage
        WHERE session_id = ?
        ORDER BY created_at ASC
      `).all(sessionId) as Array<{
        id: string;
        task_id: string | null;
        model: string | null;
        input_tokens: number;
        output_tokens: number;
        cache_read_tokens: number;
        cache_write_tokens: number;
        thought_tokens: number;
        total_tokens: number;
        cost_usd: number | null;
        duration_ms: number | null;
        generation_ms: number | null;
        ttft_ms: number | null;
        created_at: string;
      }>;

      const turns: SessionUsageTurn[] = rows.map(row => {
        const turnCache = computeCacheHitStats({
          inputTokens: row.input_tokens,
          outputTokens: row.output_tokens,
          cacheReadTokens: row.cache_read_tokens,
          cacheWriteTokens: row.cache_write_tokens,
          thoughtTokens: row.thought_tokens,
          totalTokens: row.total_tokens
        });
        return {
          id: row.id,
          taskId: row.task_id,
          model: row.model,
          inputTokens: row.input_tokens,
          outputTokens: row.output_tokens,
          cacheReadTokens: row.cache_read_tokens,
          cacheWriteTokens: row.cache_write_tokens,
          thoughtTokens: row.thought_tokens,
          totalTokens: row.total_tokens,
          totalInputTokens: turnCache.totalInputTokens,
          cacheHitRate: turnCache.rate,
          costUsd: row.cost_usd,
          durationMs: row.duration_ms,
          generationMs: row.generation_ms,
          ttftMs: row.ttft_ms,
          tps: computeTps(row.output_tokens, row.generation_ms),
          createdAt: row.created_at
        };
      });

      let lastTps: number | null = null;
      let latestTurnModel: string | null = null;
      const sortedTtft: number[] = [];
      for (let i = 0; i < turns.length; i += 1) {
        const ttft = turns[i]!.ttftMs;
        if (typeof ttft === 'number' && Number.isFinite(ttft) && ttft >= 0) {
          sortedTtft.push(ttft);
        }
      }
      sortedTtft.sort((a, b) => a - b);

      for (let i = turns.length - 1; i >= 0; i -= 1) {
        if (lastTps === null && turns[i]!.tps !== null) {
          lastTps = turns[i]!.tps;
        }
        if (latestTurnModel === null) {
          const m = normalizeTurnUsageModel(turns[i]!.model);
          if (m) latestTurnModel = m;
        }
        if (lastTps !== null && latestTurnModel !== null) break;
      }

      const effectiveModel = (session?.model?.trim() ? session.model.trim() : null) ?? latestTurnModel;
      const totals = { ...rowToTotals(agg, sortedTtft), lastTps };
      return {
        sessionId,
        ...(session ? { agentId: session.agent_id, cwd: session.cwd, model: session.model } : {}),
        effectiveModel,
        totals,
        turns
      };
    },

    async summary(filter?: UsageQueryFilter): Promise<UsageSummary> {
      const { where, params, fromIso, toIso } = buildFilterWhere(sqlite, filter);
      const agg = sqlite.prepare(`SELECT ${AGG_COLUMNS} FROM turn_usage u ${where}`).get(...params) as AggRow | undefined;
      const sortedTtft = querySortedTtft(sqlite, where, params);
      const dailyRows = sqlite.prepare(`
        SELECT date(u.created_at, 'localtime') AS day, ${AGG_COLUMNS}
        FROM turn_usage u
        ${where}
        GROUP BY day
        ORDER BY day ASC
      `).all(...params) as Array<AggRow & { day: string }>;

      const dailyMap = new Map<string, UsageDailyPoint>();
      for (const row of dailyRows) {
        const totals = rowToTotals(row);
        dailyMap.set(row.day, {
          date: row.day,
          inputTokens: totals.inputTokens,
          outputTokens: totals.outputTokens,
          cacheReadTokens: totals.cacheReadTokens,
          cacheWriteTokens: totals.cacheWriteTokens,
          thoughtTokens: totals.thoughtTokens,
          totalTokens: totals.totalTokens,
          totalInputTokens: totals.totalInputTokens,
          cacheHitRate: totals.cacheHitRate,
          costUsd: totals.costUsd,
          turnCount: totals.turnCount,
          avgTps: totals.avgTps
        });
      }

      let daily: UsageDailyPoint[];
      if (fromIso && toIso) {
        const days = generateContinuousBuckets(new Date(fromIso), new Date(toIso), 'day');
        daily = days.map(day => dailyMap.get(day) ?? {
          date: day,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          thoughtTokens: 0,
          totalTokens: 0,
          totalInputTokens: 0,
          cacheHitRate: null,
          costUsd: 0,
          turnCount: 0,
          avgTps: null
        });
      } else {
        daily = [...dailyMap.values()];
      }

      return {
        ...(fromIso ? { from: fromIso } : {}),
        ...(toIso ? { to: toIso } : {}),
        totals: rowToTotals(agg, sortedTtft),
        daily
      };
    },

    async breakdown(groupBy: UsageBreakdownGroup, filter?: UsageQueryFilter, limit = 50): Promise<UsageBreakdown> {
      const { where, params, fromIso, toIso } = buildFilterWhere(sqlite, filter);
      const safeLimit = Math.max(1, Math.min(200, Math.round(limit)));
      const agentNames = loadAgentNames(sqlite);
      const projectNames = loadProjectNames(sqlite);

      if (groupBy === 'project') {
        const rows = sqlite.prepare(`
          SELECT u.cwd AS group_key, MAX(u.created_at) AS last_active_at, ${AGG_COLUMNS}
          FROM turn_usage u
          ${where}
          GROUP BY u.cwd
          ORDER BY total_tokens DESC
          LIMIT ?
        `).all(...params, safeLimit) as Array<AggRow & { group_key: string; last_active_at: string }>;

        const ttftByCwd = queryGroupedTtft(sqlite, 'u.cwd', where, params);
        const items: UsageBreakdownItem[] = rows.map(row => ({
          key: row.group_key,
          label: projectNames.get(row.group_key) || basename(row.group_key) || row.group_key,
          sublabel: row.group_key,
          cwd: row.group_key,
          lastActiveAt: row.last_active_at,
          totals: rowToTotals(row, ttftByCwd.get(row.group_key) ?? [])
        }));
        return { groupBy, ...(fromIso ? { from: fromIso } : {}), ...(toIso ? { to: toIso } : {}), items };
      }

      if (groupBy === 'agent') {
        const rows = sqlite.prepare(`
          SELECT u.agent_id AS group_key, MAX(u.created_at) AS last_active_at, ${AGG_COLUMNS}
          FROM turn_usage u
          ${where}
          GROUP BY u.agent_id
          ORDER BY total_tokens DESC
          LIMIT ?
        `).all(...params, safeLimit) as Array<AggRow & { group_key: string; last_active_at: string }>;

        const ttftByAgent = queryGroupedTtft(sqlite, 'u.agent_id', where, params);
        const mixRows = sqlite.prepare(`
          SELECT u.agent_id AS agent_id, NULLIF(TRIM(u.model), '') AS raw_model, COALESCE(SUM(u.total_tokens), 0) AS tokens
          FROM turn_usage u
          ${where}
          GROUP BY u.agent_id, raw_model
        `).all(...params) as Array<{ agent_id: string; raw_model: string | null; tokens: number }>;

        const mixByAgent = new Map<string, Map<string, UsageBreakdownModelMixItem>>();
        for (const r of mixRows) {
          const id = describeUsageModel(r.raw_model);
          let map = mixByAgent.get(r.agent_id);
          if (!map) {
            map = new Map();
            mixByAgent.set(r.agent_id, map);
          }
          const prev = map.get(id.key);
          if (prev) {
            prev.totalTokens += Number(r.tokens ?? 0);
          } else {
            map.set(id.key, {
              key: id.key,
              label: id.label,
              totalTokens: Number(r.tokens ?? 0),
              kind: id.unrecorded ? 'unrecorded' : 'item'
            });
          }
        }

        const items: UsageBreakdownItem[] = rows.map(row => {
          const rawMix = [...(mixByAgent.get(row.group_key)?.values() ?? [])];
          rawMix.sort((a, b) => {
            if (a.kind === 'unrecorded' && b.kind !== 'unrecorded') return 1;
            if (b.kind === 'unrecorded' && a.kind !== 'unrecorded') return -1;
            return b.totalTokens - a.totalTokens || a.key.localeCompare(b.key);
          });
          return {
            key: row.group_key,
            label: agentNames.get(row.group_key) || row.group_key,
            sublabel: row.group_key,
            agentId: row.group_key,
            modelMix: rawMix,
            lastActiveAt: row.last_active_at,
            totals: rowToTotals(row, ttftByAgent.get(row.group_key) ?? [])
          };
        });
        return { groupBy, ...(fromIso ? { from: fromIso } : {}), ...(toIso ? { to: toIso } : {}), items };
      }

      if (groupBy === 'model') {
        const merged = computeModelCompositionData(where, params, agentNames);
        const items: UsageBreakdownItem[] = merged.slice(0, safeLimit).map(item => ({
          key: item.key,
          modelKey: item.modelKey,
          label: item.label,
          sublabel: item.sublabel,
          ...(item.agentId ? { agentId: item.agentId } : {}),
          ...(item.model ? { model: item.model } : {}),
          rawModels: item.rawModels,
          routes: item.routes,
          unrecorded: item.unrecorded,
          agents: item.agents,
          children: item.children,
          lastActiveAt: item.lastActiveAt,
          totals: item.totals
        }));
        return { groupBy, ...(fromIso ? { from: fromIso } : {}), ...(toIso ? { to: toIso } : {}), items };
      }

      // groupBy === 'session'
      const rows = sqlite.prepare(`
        SELECT u.session_id AS group_key,
               MAX(u.agent_id) AS agent_id,
               MAX(u.cwd) AS cwd,
               MAX(NULLIF(TRIM(u.model), '')) AS model,
               MAX(u.created_at) AS last_active_at,
               ${AGG_COLUMNS}
        FROM turn_usage u
        ${where}
        GROUP BY u.session_id
        ORDER BY total_tokens DESC
        LIMIT ?
      `).all(...params, safeLimit) as Array<AggRow & { group_key: string; agent_id: string; cwd: string; model: string | null; last_active_at: string }>;

      const ttftBySession = queryGroupedTtft(sqlite, 'u.session_id', where, params);
      const sessionIds = rows.map(r => r.group_key);
      const titles = new Map<string, string>();
      if (sessionIds.length) {
        const placeholders = sessionIds.map(() => '?').join(',');
        const sessionSources = new Map<string, string | null>();
        for (const s of sqlite.prepare(`SELECT id, source, custom_title, agent_title FROM sessions WHERE id IN (${placeholders})`).all(...sessionIds) as Array<{ id: string; source: string | null; custom_title: string | null; agent_title: string | null }>) {
          sessionSources.set(s.id, s.source);
          const resolved = resolveSessionTitle({
            customTitle: s.custom_title,
            agentTitle: s.agent_title,
            source: s.source
          });
          if (resolved) titles.set(s.id, resolved.title);
        }
        for (const t of sqlite.prepare(`
          SELECT session_id, prompt FROM tasks
          WHERE session_id IN (${placeholders})
          ORDER BY created_at ASC
        `).all(...sessionIds) as Array<{ session_id: string; prompt: string }>) {
          if (!titles.has(t.session_id)) {
            const resolved = resolveSessionTitle({
              firstPrompt: t.prompt,
              source: sessionSources.get(t.session_id)
            });
            const summary = resolved?.title ? (resolved.title.length > 60 ? `${resolved.title.slice(0, 60)}…` : resolved.title) : summarizePrompt(t.prompt);
            if (summary) titles.set(t.session_id, summary);
          }
        }
      }

      const items: UsageBreakdownItem[] = rows.map(row => {
        const agentDisplay = agentNames.get(row.agent_id) || row.agent_id;
        const projectDisplay = projectNames.get(row.cwd) || basename(row.cwd) || row.cwd;
        const cleanedModel = normalizeTurnUsageModel(row.model);
        const modelInfo = cleanedModel ? describeUsageModel(cleanedModel) : undefined;
        return {
          key: row.group_key,
          label: titles.get(row.group_key) || row.group_key,
          sublabel: `${agentDisplay} · ${projectDisplay}`,
          sessionId: row.group_key,
          agentId: row.agent_id,
          cwd: row.cwd,
          ...(cleanedModel && modelInfo && !modelInfo.unrecorded ? { model: cleanedModel, modelKey: modelInfo.key } : {}),
          lastActiveAt: row.last_active_at,
          totals: rowToTotals(row, ttftBySession.get(row.group_key) ?? [])
        };
      });
      return { groupBy, ...(fromIso ? { from: fromIso } : {}), ...(toIso ? { to: toIso } : {}), items };
    },

    async insights(query?: UsageInsightsQuery): Promise<UsageInsights> {
      const top = Math.max(1, Math.min(20, Math.round(query?.top ?? 5)));
      const agentNames = loadAgentNames(sqlite);
      const projectNames = loadProjectNames(sqlite);
      const { where, params, fromIso, toIso } = buildFilterWhere(sqlite, query);

      // 1. 当前窗口 KPI 与覆盖率
      const currentAgg = sqlite.prepare(`SELECT ${AGG_COLUMNS} FROM turn_usage u ${where}`).get(...params) as AggRow | undefined;
      const currentTtft = querySortedTtft(sqlite, where, params);
      const currentTotals = rowToTotals(currentAgg, currentTtft);

      const covRow = sqlite.prepare(`
        SELECT COUNT(*) AS total_turns,
               COALESCE(SUM(CASE WHEN u.cost_usd IS NOT NULL AND u.cost_usd > 0 THEN 1 ELSE 0 END), 0) AS with_cost,
               COALESCE(SUM(CASE WHEN u.generation_ms > 0 OR u.ttft_ms IS NOT NULL OR u.duration_ms > 0 THEN 1 ELSE 0 END), 0) AS with_timing
        FROM turn_usage u
        ${where}
      `).get(...params) as { total_turns: number; with_cost: number; with_timing: number } | undefined;

      // 2. 时间边界与自适应粒度
      let effectiveStart: Date | undefined = fromIso ? new Date(fromIso) : undefined;
      let effectiveEnd: Date | undefined = toIso ? new Date(toIso) : undefined;
      if (!effectiveStart || !effectiveEnd) {
        const bounds = sqlite.prepare(`
          SELECT MIN(u.created_at) AS min_at, MAX(u.created_at) AS max_at
          FROM turn_usage u
          ${where}
        `).get(...params) as { min_at: string | null; max_at: string | null } | undefined;
        if (!effectiveStart && bounds?.min_at) effectiveStart = new Date(bounds.min_at);
        if (!effectiveEnd && bounds?.max_at) effectiveEnd = new Date(bounds.max_at);
        if (effectiveStart && !effectiveEnd) effectiveEnd = new Date();
        if (!effectiveStart && effectiveEnd) effectiveStart = effectiveEnd;
      }

      const spanDays = effectiveStart && effectiveEnd
        ? Math.max(1, Math.round((effectiveEnd.getTime() - effectiveStart.getTime() + 1) / 86_400_000))
        : 1;
      const requestedGran = query?.granularity;
      const granularity: UsageGranularity = requestedGran && requestedGran !== 'auto'
        ? requestedGran
        : resolveAutoGranularity(spanDays);

      const buckets = effectiveStart && effectiveEnd
        ? generateContinuousBuckets(effectiveStart, effectiveEnd, granularity)
        : [];
      const bucketIndex = new Map<string, number>(buckets.map((b, i) => [b, i]));

      // 3. 环比上一周期（仅当有明确时间边界时计算；'all' 时为 null）
      let previous: (UsageTotals & UsageLatency) | null = null;
      if (fromIso && toIso) {
        const fromMs = new Date(fromIso).getTime();
        const toMs = new Date(toIso).getTime();
        const spanMs = Math.max(1, toMs - fromMs + 1);
        const prevFromIso = new Date(fromMs - spanMs).toISOString();
        const prevToIso = new Date(fromMs - 1).toISOString();
        const prevFilter = buildFilterWhere(sqlite, {
          ...query,
          from: prevFromIso,
          to: prevToIso
        });
        const prevAgg = sqlite.prepare(`SELECT ${AGG_COLUMNS} FROM turn_usage u ${prevFilter.where}`).get(...prevFilter.params) as AggRow | undefined;
        const prevTtft = querySortedTtft(sqlite, prevFilter.where, prevFilter.params);
        previous = rowToTotals(prevAgg, prevTtft);
      }

      // 4. 构成（Cross-filter 语义：每维度剔除本维度自身过滤条件）
      const buildCompositionSlices = (
        rawSlices: Array<UsageCompositionSlice & { kind: 'item' | 'unrecorded' }>
      ): UsageCompositionSlice[] => {
        const grandTotal = rawSlices.reduce((sum, item) => sum + item.totalTokens, 0);
        const ranked = rankAndMerge(rawSlices, top, { pinUnrecordedLast: true });
        const result: UsageCompositionSlice[] = ranked.kept.map(slice => ({
          ...slice,
          share: grandTotal > 0 ? slice.totalTokens / grandTotal : 0
        }));

        if (ranked.otherMembers.length > 0) {
          const otherTokens = ranked.otherMembers.reduce((s, m) => s + m.totalTokens, 0);
          const otherTurns = ranked.otherMembers.reduce((s, m) => s + m.turnCount, 0);
          const otherCost = Math.round(ranked.otherMembers.reduce((s, m) => s + m.costUsd, 0) * 1_000_000) / 1_000_000;
          result.push({
            key: USAGE_OTHER_MODEL_KEY,
            label: 'Other',
            kind: 'other',
            totalTokens: otherTokens,
            turnCount: otherTurns,
            costUsd: otherCost,
            share: grandTotal > 0 ? otherTokens / grandTotal : 0,
            members: ranked.otherMembers.map(m => ({
              key: m.key,
              label: m.label,
              totalTokens: m.totalTokens,
              turnCount: m.turnCount
            }))
          });
        }

        if (ranked.unrecorded) {
          result.push({
            ...ranked.unrecorded,
            share: grandTotal > 0 ? ranked.unrecorded.totalTokens / grandTotal : 0
          });
        }

        return result;
      };

      // 4a. composition.model（剔除 modelKey / model）
      const modelCompFilter = buildFilterWhere(sqlite, {
        ...query,
        modelKey: undefined,
        model: undefined
      });
      const modelCompData = computeModelCompositionData(modelCompFilter.where, modelCompFilter.params, agentNames);
      const compositionModel = buildCompositionSlices(
        modelCompData.map(item => ({
          key: item.key,
          label: item.label,
          sublabel: item.sublabel,
          kind: item.kind,
          totalTokens: item.totals.totalTokens,
          turnCount: item.totals.turnCount,
          costUsd: item.totals.costUsd,
          share: 0,
          cacheHitRate: item.totals.cacheHitRate ?? null,
          avgTps: item.totals.avgTps,
          ...(item.unrecorded ? { agents: item.agents } : { rawModels: item.rawModels })
        }))
      );

      // 4b. composition.agent（剔除 agentId）
      const agentCompFilter = buildFilterWhere(sqlite, {
        ...query,
        agentId: undefined
      });
      const agentCompRows = sqlite.prepare(`
        SELECT u.agent_id AS group_key, ${AGG_COLUMNS}
        FROM turn_usage u
        ${agentCompFilter.where}
        GROUP BY u.agent_id
      `).all(...agentCompFilter.params) as Array<AggRow & { group_key: string }>;
      const compositionAgent = buildCompositionSlices(
        agentCompRows.map(row => {
          const totals = rowToTotals(row);
          return {
            key: row.group_key,
            label: agentNames.get(row.group_key) || row.group_key,
            sublabel: row.group_key,
            kind: 'item' as const,
            totalTokens: totals.totalTokens,
            turnCount: totals.turnCount,
            costUsd: totals.costUsd,
            share: 0,
            cacheHitRate: totals.cacheHitRate ?? null,
            avgTps: totals.avgTps
          };
        })
      );

      // 4c. composition.project（剔除 project）
      const projectCompFilter = buildFilterWhere(sqlite, {
        ...query,
        project: undefined
      });
      const projectCompRows = sqlite.prepare(`
        SELECT u.cwd AS group_key, ${AGG_COLUMNS}
        FROM turn_usage u
        ${projectCompFilter.where}
        GROUP BY u.cwd
      `).all(...projectCompFilter.params) as Array<AggRow & { group_key: string }>;
      const compositionProject = buildCompositionSlices(
        projectCompRows.map(row => {
          const totals = rowToTotals(row);
          return {
            key: row.group_key,
            label: projectNames.get(row.group_key) || basename(row.group_key) || row.group_key,
            sublabel: row.group_key,
            kind: 'item' as const,
            totalTokens: totals.totalTokens,
            turnCount: totals.turnCount,
            costUsd: totals.costUsd,
            share: 0,
            cacheHitRate: totals.cacheHitRate ?? null,
            avgTps: totals.avgTps
          };
        })
      );

      // 5. 当前完整筛选下的模型聚合（供 coverage.withModel、efficiency 与 series.byModel 共用同一 rankAndMerge）
      const filteredModelData = (query?.modelKey || query?.model)
        ? computeModelCompositionData(where, params, agentNames)
        : modelCompData;

      const withModelTurns = filteredModelData
        .filter(item => !item.unrecorded)
        .reduce((sum, item) => sum + item.totals.turnCount, 0);

      const rankedFilteredModels = rankAndMerge(
        filteredModelData.map(item => ({
          ...item,
          totalTokens: item.totals.totalTokens,
          turnCount: item.totals.turnCount
        })),
        top,
        { pinUnrecordedLast: true }
      );

      const keptModelKeys = new Set(rankedFilteredModels.kept.map(m => m.key));
      const otherModelKeys = new Set(rankedFilteredModels.otherMembers.map(m => m.key));

      // 5a. Efficiency rows（与 composition / series 同源 Top N + Other + Unrecorded）
      const toEfficiencyRow = (
        base: UsageSliceBase,
        agg: MutableAgg,
        ttftValues: readonly number[]
      ): UsageEfficiencyRow => {
        const totals = mutableToTotals(agg, ttftValues);
        const totalInput = totals.totalInputTokens ?? agg.totalInputTokens;
        const freshInputTokens = Math.max(0, totalInput - totals.cacheReadTokens - totals.cacheWriteTokens);
        return {
          ...base,
          freshInputTokens,
          cacheReadTokens: totals.cacheReadTokens,
          cacheWriteTokens: totals.cacheWriteTokens,
          outputTokens: totals.outputTokens,
          thoughtTokens: totals.thoughtTokens,
          totalInputTokens: totalInput,
          cacheHitRate: totals.cacheHitRate ?? null,
          avgTps: totals.avgTps,
          turnCount: totals.turnCount,
          latency: {
            ttftP50Ms: totals.ttftP50Ms ?? null,
            ttftP90Ms: totals.ttftP90Ms ?? null,
            avgDurationMs: totals.avgDurationMs ?? null
          }
        };
      };

      const efficiency: UsageEfficiencyRow[] = rankedFilteredModels.kept.map(item =>
        toEfficiencyRow(
          { key: item.key, label: item.label, sublabel: item.sublabel, kind: 'item' },
          item.agg,
          item.ttftValues
        )
      );
      if (rankedFilteredModels.otherMembers.length > 0) {
        const otherAgg = createEmptyMutableAgg();
        for (const member of rankedFilteredModels.otherMembers) {
          otherAgg.inputTokens += member.agg.inputTokens;
          otherAgg.outputTokens += member.agg.outputTokens;
          otherAgg.cacheReadTokens += member.agg.cacheReadTokens;
          otherAgg.cacheWriteTokens += member.agg.cacheWriteTokens;
          otherAgg.thoughtTokens += member.agg.thoughtTokens;
          otherAgg.totalTokens += member.agg.totalTokens;
          otherAgg.totalInputTokens += member.agg.totalInputTokens;
          otherAgg.costUsd += member.agg.costUsd;
          otherAgg.turnCount += member.agg.turnCount;
          otherAgg.sessionCount += member.agg.sessionCount;
          otherAgg.totalGenerationMs += member.agg.totalGenerationMs;
          otherAgg.totalDurationMs += member.agg.totalDurationMs;
          otherAgg.durationCount += member.agg.durationCount;
          otherAgg.genOutputTokens += member.agg.genOutputTokens;
        }
        const otherTtft = mergeSortedNumbers(rankedFilteredModels.otherMembers.map(m => m.ttftValues));
        efficiency.push(
          toEfficiencyRow(
            { key: USAGE_OTHER_MODEL_KEY, label: 'Other', kind: 'other' },
            otherAgg,
            otherTtft
          )
        );
      }
      if (rankedFilteredModels.unrecorded) {
        efficiency.push(
          toEfficiencyRow(
            {
              key: rankedFilteredModels.unrecorded.key,
              label: rankedFilteredModels.unrecorded.label,
              sublabel: rankedFilteredModels.unrecorded.sublabel,
              kind: 'unrecorded'
            },
            rankedFilteredModels.unrecorded.agg,
            rankedFilteredModels.unrecorded.ttftValues
          )
        );
      }

      // 6. 时间序列（byModel / byAgent / byTokenType / cacheHitRate / turns / spark）
      const bucketExpr = bucketSqlExpr(granularity);
      const bucketCount = buckets.length;
      const spark = new Array<number>(bucketCount).fill(0);
      const freshInputArr = new Array<number>(bucketCount).fill(0);
      const cacheReadArr = new Array<number>(bucketCount).fill(0);
      const cacheWriteArr = new Array<number>(bucketCount).fill(0);
      const outputArr = new Array<number>(bucketCount).fill(0);
      const thoughtArr = new Array<number>(bucketCount).fill(0);
      const cacheHitRateArr = new Array<number | null>(bucketCount).fill(null);
      const turnsArr = new Array<number>(bucketCount).fill(0);

      if (bucketCount > 0) {
        const bucketTotalsRows = sqlite.prepare(`
          SELECT ${bucketExpr} AS bucket, ${AGG_COLUMNS}
          FROM turn_usage u
          ${where}
          GROUP BY bucket
        `).all(...params) as Array<AggRow & { bucket: string }>;

        for (const row of bucketTotalsRows) {
          const idx = bucketIndex.get(row.bucket);
          if (idx === undefined) continue;
          const t = rowToTotals(row);
          const totalIn = t.totalInputTokens ?? 0;
          spark[idx] = t.totalTokens;
          freshInputArr[idx] = Math.max(0, totalIn - t.cacheReadTokens - t.cacheWriteTokens);
          cacheReadArr[idx] = t.cacheReadTokens;
          cacheWriteArr[idx] = t.cacheWriteTokens;
          outputArr[idx] = t.outputTokens;
          thoughtArr[idx] = t.thoughtTokens;
          cacheHitRateArr[idx] = t.cacheHitRate ?? null;
          turnsArr[idx] = t.turnCount;
        }
      }

      // 6a. series.byModel（与 rankedFilteredModels 完全对齐；未记录排在数组首位以便堆叠在最底层）
      const modelSeriesMap = new Map<string, UsageSeries>();
      const ensureModelSeries = (base: UsageSliceBase): UsageSeries => {
        let s = modelSeriesMap.get(base.key);
        if (!s) {
          s = { ...base, values: new Array<number>(bucketCount).fill(0) };
          modelSeriesMap.set(base.key, s);
        }
        return s;
      };
      if (rankedFilteredModels.unrecorded) {
        ensureModelSeries({
          key: rankedFilteredModels.unrecorded.key,
          label: rankedFilteredModels.unrecorded.label,
          sublabel: rankedFilteredModels.unrecorded.sublabel,
          kind: 'unrecorded'
        });
      }
      if (rankedFilteredModels.otherMembers.length > 0) {
        ensureModelSeries({ key: USAGE_OTHER_MODEL_KEY, label: 'Other', kind: 'other' });
      }
      for (const item of rankedFilteredModels.kept) {
        ensureModelSeries({ key: item.key, label: item.label, sublabel: item.sublabel, kind: 'item' });
      }

      if (bucketCount > 0 && modelSeriesMap.size > 0) {
        const modelBucketRows = sqlite.prepare(`
          SELECT ${bucketExpr} AS bucket, NULLIF(TRIM(u.model), '') AS raw_model, COALESCE(SUM(u.total_tokens), 0) AS tokens
          FROM turn_usage u
          ${where}
          GROUP BY bucket, raw_model
        `).all(...params) as Array<{ bucket: string; raw_model: string | null; tokens: number }>;

        for (const row of modelBucketRows) {
          const idx = bucketIndex.get(row.bucket);
          if (idx === undefined) continue;
          const id = describeUsageModel(row.raw_model);
          const targetKey = id.unrecorded
            ? USAGE_UNRECORDED_MODEL_KEY
            : keptModelKeys.has(id.key)
              ? id.key
              : otherModelKeys.has(id.key)
                ? USAGE_OTHER_MODEL_KEY
                : undefined;
          if (!targetKey) continue;
          const series = modelSeriesMap.get(targetKey);
          if (series) series.values[idx] = (series.values[idx] ?? 0) + Number(row.tokens ?? 0);
        }
      }
      // 顺序：未记录（堆叠最底层） → 常规 Top N → 其他
      const seriesByModel: UsageSeries[] = [];
      if (modelSeriesMap.has(USAGE_UNRECORDED_MODEL_KEY)) {
        seriesByModel.push(modelSeriesMap.get(USAGE_UNRECORDED_MODEL_KEY)!);
      }
      for (const item of rankedFilteredModels.kept) {
        const s = modelSeriesMap.get(item.key);
        if (s) seriesByModel.push(s);
      }
      if (modelSeriesMap.has(USAGE_OTHER_MODEL_KEY)) {
        seriesByModel.push(modelSeriesMap.get(USAGE_OTHER_MODEL_KEY)!);
      }

      // 6b. series.byAgent
      const filteredAgentRows = query?.agentId
        ? sqlite.prepare(`SELECT u.agent_id AS group_key, ${AGG_COLUMNS} FROM turn_usage u ${where} GROUP BY u.agent_id`).all(...params) as Array<AggRow & { group_key: string }>
        : agentCompRows;
      const rankedAgents = rankAndMerge(
        filteredAgentRows.map(row => ({
          key: row.group_key,
          label: agentNames.get(row.group_key) || row.group_key,
          sublabel: row.group_key,
          kind: 'item' as const,
          totalTokens: Number(row.total_tokens ?? 0),
          turnCount: Number(row.turn_count ?? 0)
        })),
        top,
        { pinUnrecordedLast: true }
      );
      const keptAgentKeys = new Set(rankedAgents.kept.map(a => a.key));
      const otherAgentKeys = new Set(rankedAgents.otherMembers.map(a => a.key));
      const agentSeriesMap = new Map<string, UsageSeries>();
      for (const item of rankedAgents.kept) {
        agentSeriesMap.set(item.key, {
          key: item.key,
          label: item.label,
          sublabel: item.sublabel,
          kind: 'item',
          values: new Array<number>(bucketCount).fill(0)
        });
      }
      if (rankedAgents.otherMembers.length > 0) {
        agentSeriesMap.set(USAGE_OTHER_MODEL_KEY, {
          key: USAGE_OTHER_MODEL_KEY,
          label: 'Other',
          kind: 'other',
          values: new Array<number>(bucketCount).fill(0)
        });
      }
      if (bucketCount > 0 && agentSeriesMap.size > 0) {
        const agentBucketRows = sqlite.prepare(`
          SELECT ${bucketExpr} AS bucket, u.agent_id AS agent_id, COALESCE(SUM(u.total_tokens), 0) AS tokens
          FROM turn_usage u
          ${where}
          GROUP BY bucket, u.agent_id
        `).all(...params) as Array<{ bucket: string; agent_id: string; tokens: number }>;
        for (const row of agentBucketRows) {
          const idx = bucketIndex.get(row.bucket);
          if (idx === undefined) continue;
          const targetKey = keptAgentKeys.has(row.agent_id)
            ? row.agent_id
            : otherAgentKeys.has(row.agent_id)
              ? USAGE_OTHER_MODEL_KEY
              : undefined;
          if (!targetKey) continue;
          const series = agentSeriesMap.get(targetKey);
          if (series) series.values[idx] = (series.values[idx] ?? 0) + Number(row.tokens ?? 0);
        }
      }
      const seriesByAgent: UsageSeries[] = [
        ...rankedAgents.kept.map(item => agentSeriesMap.get(item.key)!).filter(Boolean),
        ...(agentSeriesMap.has(USAGE_OTHER_MODEL_KEY) ? [agentSeriesMap.get(USAGE_OTHER_MODEL_KEY)!] : [])
      ];

      // 7. 7×24 活跃热力图（仅范围 >= 3 天返回，否则为 null）
      let activity: { turns: number[][]; tokens: number[][] } | null = null;
      if (spanDays >= 3 && (covRow?.total_turns ?? 0) > 0) {
        const turnsGrid = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));
        const tokensGrid = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));
        const heatRows = sqlite.prepare(`
          SELECT CAST(strftime('%w', u.created_at, 'localtime') AS INTEGER) AS dow,
                 CAST(strftime('%H', u.created_at, 'localtime') AS INTEGER) AS hour,
                 COUNT(*) AS turns,
                 COALESCE(SUM(u.total_tokens), 0) AS tokens
          FROM turn_usage u
          ${where}
          GROUP BY dow, hour
        `).all(...params) as Array<{ dow: number; hour: number; turns: number; tokens: number }>;
        for (const row of heatRows) {
          if (row.hour < 0 || row.hour > 23) continue;
          const mondayZeroDow = (row.dow + 6) % 7; // 0=Mon..6=Sun
          turnsGrid[mondayZeroDow]![row.hour] = Number(row.turns ?? 0);
          tokensGrid[mondayZeroDow]![row.hour] = Number(row.tokens ?? 0);
        }
        activity = { turns: turnsGrid, tokens: tokensGrid };
      }

      return {
        range: {
          ...(fromIso ? { from: fromIso } : {}),
          ...(toIso ? { to: toIso } : {}),
          granularity,
          buckets
        },
        kpis: {
          current: currentTotals,
          previous,
          spark
        },
        composition: {
          model: compositionModel,
          agent: compositionAgent,
          project: compositionProject
        },
        series: {
          byModel: seriesByModel,
          byAgent: seriesByAgent,
          byTokenType: {
            freshInput: freshInputArr,
            cacheRead: cacheReadArr,
            cacheWrite: cacheWriteArr,
            output: outputArr,
            thought: thoughtArr
          },
          cacheHitRate: cacheHitRateArr,
          turns: turnsArr
        },
        efficiency,
        activity,
        coverage: {
          totalTurns: Number(covRow?.total_turns ?? 0),
          withModel: withModelTurns,
          withCost: Number(covRow?.with_cost ?? 0),
          withTiming: Number(covRow?.with_timing ?? 0)
        }
      };
    }
  };
}
