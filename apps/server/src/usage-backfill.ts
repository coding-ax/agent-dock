import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  makeId,
  normalizeTurnUsageModel,
  resolveClaudeSlotFromEnv,
  resolveEffectiveModelFromConfigOptions,
  resolveUsageModelFromTurn,
  type AgentConfig,
  type Session,
  type TurnUsageRecord
} from '@agent-dock/agent-dock-shared';

export interface UsageBackfillTarget {
  listSessions(): Promise<Session[]>;
  saveTurnUsage(record: TurnUsageRecord): Promise<boolean>;
  backfillSessionModel?(sessionId: string, model: string): Promise<number>;
  listSessionIdsWithMissingModel?(): Promise<string[]>;
  listAgents?(): Promise<AgentConfig[]>;
}

type AcpxUsageEntry = {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  thought_tokens?: number;
  total_tokens?: number;
};

type AcpxSessionFile = {
  created_at?: string;
  updated_at?: string;
  last_prompt_at?: string;
  cumulative_cost?: { amount?: number; currency?: string };
  request_token_usage?: Record<string, AcpxUsageEntry>;
  acpx?: {
    current_model_id?: string;
    config_options?: Array<Record<string, unknown>>;
  };
};

const toNonNegInt = (value: unknown): number => {
  const num = Number(value ?? 0);
  return Number.isFinite(num) && num > 0 ? Math.round(num) : 0;
};

const nonEmptyString = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/**
 * 从 Herder 引擎转录 JSONL 文件中无损提取该会话真实使用过的模型名：
 * 仅读取原始日志中显式记录的模型字段（如 Antigravity PLANNER_RESPONSE.model、
 * Claude message.model、Codex/Trae turn_context.payload.model、Pi/OMP model_change / message.model 等），
 * 绝不凭 Agent 当前默认配置猜测。
 */
export function extractModelFromTranscriptJsonl(content: string): string | undefined {
  let detected: string | undefined;
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    if (!line || !line.startsWith('{')) continue;
    let obj: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      obj = parsed as Record<string, unknown>;
    } catch {
      continue;
    }

    // 1. Antigravity PLANNER_RESPONSE / Qwen assistant / generic top-level model
    if (obj.type === 'PLANNER_RESPONSE') {
      const m = normalizeTurnUsageModel(obj.model);
      if (m) detected = m;
      continue;
    }

    // 2. Codex / Trae rollout turn_context / session_meta / token_usage_record
    const payload = asRecord(obj.payload);
    if ((obj.type === 'turn_context' || obj.type === 'session_meta' || obj.type === 'token_usage_record') && payload) {
      const m = normalizeTurnUsageModel(payload.model ?? asRecord(payload.info)?.model);
      if (m) detected = m;
      continue;
    }

    // 3. Pi / OMP model_change
    if (obj.type === 'model_change') {
      const modelId = nonEmptyString(obj.modelId ?? obj.model);
      const provider = nonEmptyString(obj.provider);
      const raw = modelId && provider && !modelId.toLowerCase().startsWith(`${provider.toLowerCase()}/`)
        ? `${provider}/${modelId}`
        : modelId;
      const m = normalizeTurnUsageModel(raw);
      if (m) detected = m;
      continue;
    }

    // 4. Claude / Qoder / Droid / Pi / OMP / Kimi message.model
    const msg = asRecord(obj.message);
    if (msg) {
      const attrs = asRecord(msg.attributes);
      const modelId = nonEmptyString(msg.model ?? attrs?.model);
      const provider = nonEmptyString(msg.provider);
      const raw = modelId && provider && !modelId.toLowerCase().startsWith(`${provider.toLowerCase()}/`)
        ? `${provider}/${modelId}`
        : modelId;
      const m = normalizeTurnUsageModel(raw);
      if (m) detected = m;
      continue;
    }

    // 5. Copilot assistant.usage / Grok params.update.model / top-level model
    const data = asRecord(obj.data);
    const params = asRecord(obj.params);
    const update = asRecord(params?.update);
    const fallback = normalizeTurnUsageModel(data?.model ?? update?.model ?? obj.model);
    if (fallback) detected = fallback;
  }
  return detected;
}

/**
 * 从已有会话对应的 `.agentdock/acpx/sessions/<sessionId>.json` 与 Herder transcript JSONL 中：
 * 1. 回填缺失的单轮 token 消耗记录（含 acpx.current_model_id / config_options 解析出的真实模型）；
 * 2. 对库内历史 `turn_usage.model IS NULL` 的会话做一次性无损模型补齐（只读磁盘原始元数据，绝不用当前 Agent 默认模型猜测）。
 *
 * 按文件 mtime 做内存缓存，避免频繁请求看板时重复读盘。
 */
export function createUsageBackfiller(
  target: UsageBackfillTarget,
  options: { minIntervalMs?: number; homeDir?: string } = {}
) {
  const scannedMtime = new Map<string, number>();
  const missingModelAttempted = new Map<string, number>();
  const minIntervalMs = Math.max(0, options.minIntervalMs ?? 60_000);
  let lastSyncedAt = 0;
  let inFlight: Promise<number> | undefined;

  async function loadClaudeSettings(): Promise<{ env: Record<string, unknown>; model?: string }> {
    try {
      const baseHome = options.homeDir ?? homedir();
      const raw = await readFile(join(baseHome, '.claude', 'settings.json'), 'utf8');
      const parsed = JSON.parse(raw) as { env?: Record<string, unknown>; model?: unknown };
      return {
        env: parsed?.env && typeof parsed.env === 'object' ? parsed.env : {},
        ...(typeof parsed?.model === 'string' && parsed.model.trim() ? { model: parsed.model.trim() } : {})
      };
    } catch {
      return { env: {} };
    }
  }

  function makeClaudeSlotResolver(
    agentId: string,
    agentEnvMap: Map<string, Record<string, string>>,
    claudeSettings: { env: Record<string, unknown>; model?: string }
  ): ((alias: string) => string | undefined) | undefined {
    const normalized = agentId.trim().toLowerCase();
    if (normalized !== 'claude' && !normalized.startsWith('claude-') && !normalized.startsWith('cc-')) {
      return undefined;
    }
    const mergedEnv: Record<string, unknown> = {
      ...process.env,
      ...claudeSettings.env,
      ...(agentEnvMap.get(agentId) ?? {})
    };
    return (alias: string) => resolveClaudeSlotFromEnv(alias, mergedEnv, claudeSettings.model);
  }

  async function runOnce(): Promise<number> {
    const [sessions, agents, claudeSettings] = await Promise.all([
      target.listSessions(),
      target.listAgents ? target.listAgents().catch(() => []) : Promise.resolve([]),
      loadClaudeSettings()
    ]);
    const agentEnvMap = new Map<string, Record<string, string>>();
    for (const agent of agents) {
      if (agent?.id && agent.env) agentEnvMap.set(agent.id, agent.env);
    }
    const sessionsById = new Map<string, Session>(sessions.map(s => [s.id, s]));
    let touched = 0;

    // Pass 1: 扫描 .agentdock/acpx/sessions/<id>.json 回填缺失轮次并同时补齐 model
    for (const session of sessions) {
      if (!session.cwd) continue;
      const filePath = join(session.cwd, '.agentdock', 'acpx', 'sessions', `${session.id}.json`);
      let mtimeMs: number;
      try {
        const info = await stat(filePath);
        mtimeMs = info.mtimeMs;
      } catch {
        continue;
      }
      if (scannedMtime.get(filePath) === mtimeMs) continue;

      let parsed: AcpxSessionFile;
      try {
        parsed = JSON.parse(await readFile(filePath, 'utf8')) as AcpxSessionFile;
      } catch {
        scannedMtime.set(filePath, mtimeMs);
        continue;
      }
      scannedMtime.set(filePath, mtimeMs);

      const slotResolver = makeClaudeSlotResolver(session.agentId, agentEnvMap, claudeSettings);
      const resolvedModel = resolveUsageModelFromTurn({
        eventModel: parsed.acpx?.current_model_id,
        configOptions: parsed.acpx?.config_options,
        sessionModel: session.model,
        agentId: session.agentId,
        slotResolver
      }) ?? null;

      const reqMap = parsed.request_token_usage;
      if (!reqMap || typeof reqMap !== 'object') continue;
      const entries = Object.entries(reqMap)
        .map(([requestId, raw]) => {
          const inputTokens = toNonNegInt(raw?.input_tokens);
          const rawOutput = toNonNegInt(raw?.output_tokens);
          const cacheReadTokens = toNonNegInt(raw?.cache_read_input_tokens);
          const cacheWriteTokens = toNonNegInt(raw?.cache_creation_input_tokens);
          const thoughtTokens = toNonNegInt(raw?.thought_tokens);
          const rawTotal = toNonNegInt(raw?.total_tokens);
          const baseSum = inputTokens + rawOutput + cacheReadTokens + cacheWriteTokens;
          const outputTokens = thoughtTokens > 0 && rawTotal > 0 && rawTotal === baseSum + thoughtTokens ? rawOutput + thoughtTokens : rawOutput;
          const totalTokens = rawTotal > 0 ? rawTotal : inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
          return { requestId, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, thoughtTokens, totalTokens };
        })
        .filter(item => item.totalTokens > 0 || item.inputTokens > 0 || item.outputTokens > 0);

      if (!entries.length) continue;

      const totalSessionTokens = entries.reduce((sum, item) => sum + item.totalTokens, 0);
      const totalCost = typeof parsed.cumulative_cost?.amount === 'number' && Number.isFinite(parsed.cumulative_cost.amount) && parsed.cumulative_cost.amount > 0
        ? parsed.cumulative_cost.amount
        : undefined;
      const fallbackTimestamp = parsed.last_prompt_at || parsed.updated_at || session.lastMessageAt || session.updatedAt || session.createdAt;

      for (const item of entries) {
        const costUsd = totalCost !== undefined && totalSessionTokens > 0
          ? Math.round((totalCost * (item.totalTokens / totalSessionTokens)) * 1_000_000) / 1_000_000
          : null;
        const ok = await target.saveTurnUsage({
          id: makeId('tu'),
          sessionId: session.id,
          taskId: null,
          requestId: item.requestId,
          agentId: session.agentId,
          cwd: session.cwd,
          model: resolvedModel,
          inputTokens: item.inputTokens,
          outputTokens: item.outputTokens,
          cacheReadTokens: item.cacheReadTokens,
          cacheWriteTokens: item.cacheWriteTokens,
          thoughtTokens: item.thoughtTokens,
          totalTokens: item.totalTokens,
          costUsd,
          durationMs: null,
          generationMs: null,
          ttftMs: null,
          source: 'acpx-backfill',
          createdAt: fallbackTimestamp
        });
        if (ok) touched += 1;
      }
    }

    // Pass 2: 精准修补库内既有 model IS NULL 的历史会话（覆盖实时 acp、acpx-backfill 与 herder 引擎）
    if (target.listSessionIdsWithMissingModel && target.backfillSessionModel) {
      const missingSessionIds = await target.listSessionIdsWithMissingModel();
      for (const sessionId of missingSessionIds) {
        const session = sessionsById.get(sessionId);
        if (!session) continue;
        const slotResolver = makeClaudeSlotResolver(session.agentId, agentEnvMap, claudeSettings);

        // 2a. 尝试从 acpx 会话 JSON 恢复真实模型
        let recoveredModel: string | undefined;
        let sourceMtime = -1;

        if (session.cwd) {
          const acpxPath = join(session.cwd, '.agentdock', 'acpx', 'sessions', `${session.id}.json`);
          try {
            const info = await stat(acpxPath);
            sourceMtime = info.mtimeMs;
            if (missingModelAttempted.get(sessionId) === sourceMtime) continue;
            const parsed = JSON.parse(await readFile(acpxPath, 'utf8')) as AcpxSessionFile;
            recoveredModel = resolveEffectiveModelFromConfigOptions(
              parsed.acpx?.config_options,
              parsed.acpx?.current_model_id,
              session.agentId,
              slotResolver
            );
          } catch {
            // acpx 文件不存在或不可读，继续尝试 herder transcript
          }
        }

        // 2b. 尝试从 herder 引擎 transcriptPath 恢复真实模型
        const transcriptPath = typeof session.engineMeta?.transcriptPath === 'string'
          ? session.engineMeta.transcriptPath.trim()
          : '';
        if (!recoveredModel && transcriptPath) {
          try {
            const info = await stat(transcriptPath);
            sourceMtime = info.mtimeMs;
            if (missingModelAttempted.get(sessionId) === sourceMtime) continue;
            const content = await readFile(transcriptPath, 'utf8');
            recoveredModel = extractModelFromTranscriptJsonl(content);
          } catch {
            // transcript 文件已缺失或不可读，保持 NULL -> 未记录模型
          }
        }

        // 2c. 若会话本身已显式指定 session.model（非推断），也可作为可靠依据
        if (!recoveredModel && session.model?.trim()) {
          recoveredModel = resolveEffectiveModelFromConfigOptions(
            undefined,
            session.model,
            session.agentId,
            slotResolver
          );
        }

        missingModelAttempted.set(sessionId, sourceMtime);
        if (recoveredModel) {
          const updated = await target.backfillSessionModel(sessionId, recoveredModel);
          touched += updated;
        }
      }
    }

    return touched;
  }

  return {
    async sync(force = false): Promise<number> {
      const nowMs = Date.now();
      if (!force && lastSyncedAt > 0 && nowMs - lastSyncedAt < minIntervalMs) return 0;
      if (!inFlight) {
        inFlight = runOnce().finally(() => {
          lastSyncedAt = Date.now();
          inFlight = undefined;
        });
      }
      return inFlight;
    }
  };
}
