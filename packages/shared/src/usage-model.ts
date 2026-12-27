import { formatModelDisplayId } from './agent-model-value.js';

export const USAGE_UNRECORDED_MODEL_KEY = '__unrecorded__';
export const USAGE_OTHER_MODEL_KEY = '__other__';

const LEGACY_UNRECORDED_LABELS = new Set([
  '默认模型',
  'default model',
  '__unrecorded__',
  '__unresolved__'
]);

const CLAUDE_SLOT_ALIASES = new Set(['default', 'opus', 'sonnet', 'haiku']);
const GENERIC_SLOT_NAMES = new Set(['default', 'recommended', 'opus', 'sonnet', 'haiku', 'auto']);

const BRAND_WORDS: Record<string, string> = {
  gpt: 'GPT',
  deepseek: 'DeepSeek',
  claude: 'Claude',
  gemini: 'Gemini',
  qwen: 'Qwen',
  kimi: 'Kimi',
  glm: 'GLM',
  o1: 'o1',
  o3: 'o3',
  o4: 'o4',
  sg: 'SG',
  cn: 'CN',
  us: 'US',
  eu: 'EU',
  uk: 'UK',
  jp: 'JP',
  kr: 'KR',
  hk: 'HK',
  vl: 'VL',
  r1: 'R1',
  r2: 'R2',
  ai: 'AI'
};

export interface UsageModelIdentity {
  /** 合并键：去渠道前缀、去变体后缀、小写；空或历史残留「默认模型」→ '__unrecorded__' */
  key: string;
  /** 面向人类的展示名；未记录模型默认给英文兜底，前端再按 locale 本地化 */
  label: string;
  /** 解码后的原始可读 ID（不含 opaque JSON 数组外壳），用于副名 / Tooltip 等宽展示 */
  raw: string | null;
  /** 渠道前缀（如 'cpa' / 'workbuddy-ai' / 'magpie/trae-cn'）；直连时为 undefined */
  route?: string;
  /** 原始变体标签（如 '1m' / '200k'），供 i18n 本地化 */
  variantTag?: string;
  /** 变体展示文案（如 '[1m]' -> '1M 上下文'） */
  variant?: string;
  unrecorded: boolean;
}

function formatVariantDisplay(tag: string): string {
  const ctxMatch = /^(\d+(?:\.\d+)?)([mk])$/i.exec(tag.trim());
  if (ctxMatch) {
    return `${ctxMatch[1]}${ctxMatch[2]!.toUpperCase()} 上下文`;
  }
  return tag.trim();
}

const SAFE_BEAUTIFY_RE = /^[A-Za-z0-9.-]+$/;
const OPAQUE_HEX_RE = /^[0-9a-f]{16,}$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHORT_DIGITS_RE = /^\d{1,2}$/;

function beautifyModelName(modelPart: string): string {
  if (!modelPart || !SAFE_BEAUTIFY_RE.test(modelPart)) return modelPart;
  if (OPAQUE_HEX_RE.test(modelPart) || UUID_RE.test(modelPart)) return modelPart;
  if (modelPart.startsWith('-') || modelPart.endsWith('-') || modelPart.includes('--')) {
    return modelPart;
  }

  const rawTokens = modelPart.split('-');
  if (!rawTokens.length || rawTokens.some(t => !t)) return modelPart;

  // 相邻短纯数字段合成版本号（5-5 → 5.5，3-5 → 3.5），保留已有小数点（4.1）和长日期段（20241022）
  const merged: string[] = [];
  for (let i = 0; i < rawTokens.length; i += 1) {
    const token = rawTokens[i]!;
    if (SHORT_DIGITS_RE.test(token)) {
      let version = token;
      while (i + 1 < rawTokens.length && SHORT_DIGITS_RE.test(rawTokens[i + 1]!)) {
        i += 1;
        version = `${version}.${rawTokens[i]!}`;
      }
      merged.push(version);
    } else {
      merged.push(token);
    }
  }

  const formatted = merged.map(token => {
    const lower = token.toLowerCase();
    const mapped = BRAND_WORDS[lower];
    if (mapped) return mapped;
    if (/^\d+(?:\.\d+)*$/.test(token)) return token;
    if (/^[a-zA-Z]/.test(token)) {
      return `${token[0]!.toUpperCase()}${token.slice(1).toLowerCase()}`;
    }
    return token;
  });

  const result = formatted.join(' ').trim();
  return result || modelPart;
}

/**
 * 规范化用量模型标识（前后端共用）：
 * - NULL / 空串 / 历史残留 '默认模型' 统一归入 '__unrecorded__'
 * - opaque JSON 二元组先经 formatModelDisplayId() 解码
 * - 提取渠道前缀（最后一道 '/' 之前）与尾缀变体（如 '[1m]'）
 * - 同款模型归并到同一小写 key，并生成可读展示名（歧义或失败时回退原始 ID）
 */
export function describeUsageModel(raw: string | null | undefined): UsageModelIdentity {
  if (typeof raw !== 'string') {
    return {
      key: USAGE_UNRECORDED_MODEL_KEY,
      label: 'Model not recorded',
      raw: null,
      unrecorded: true
    };
  }
  const trimmed = raw.trim();
  if (!trimmed || LEGACY_UNRECORDED_LABELS.has(trimmed.toLowerCase())) {
    return {
      key: USAGE_UNRECORDED_MODEL_KEY,
      label: 'Model not recorded',
      raw: null,
      unrecorded: true
    };
  }

  const decoded = formatModelDisplayId(trimmed).trim();
  if (!decoded || LEGACY_UNRECORDED_LABELS.has(decoded.toLowerCase())) {
    return {
      key: USAGE_UNRECORDED_MODEL_KEY,
      label: 'Model not recorded',
      raw: null,
      unrecorded: true
    };
  }

  let withoutVariant = decoded;
  let variantTag: string | undefined;
  let variant: string | undefined;
  const variantMatch = /\[([^\]]+)\]$/.exec(withoutVariant);
  if (variantMatch && variantMatch[1]?.trim()) {
    variantTag = variantMatch[1].trim();
    variant = formatVariantDisplay(variantTag);
    withoutVariant = withoutVariant.slice(0, variantMatch.index).trim();
  }

  let route: string | undefined;
  let modelPart = withoutVariant;
  const lastSlash = withoutVariant.lastIndexOf('/');
  if (lastSlash > 0 && lastSlash < withoutVariant.length - 1) {
    route = withoutVariant.slice(0, lastSlash).trim() || undefined;
    modelPart = withoutVariant.slice(lastSlash + 1).trim();
  }

  if (!modelPart || LEGACY_UNRECORDED_LABELS.has(modelPart.toLowerCase())) {
    return {
      key: USAGE_UNRECORDED_MODEL_KEY,
      label: 'Model not recorded',
      raw: null,
      unrecorded: true
    };
  }

  const key = modelPart.toLowerCase();
  const label = beautifyModelName(modelPart);
  return {
    key,
    label,
    raw: decoded,
    ...(route ? { route } : {}),
    ...(variantTag ? { variantTag } : {}),
    ...(variant ? { variant } : {}),
    unrecorded: false
  };
}

/**
 * 清洗单轮 usage 落库用的模型 ID（只用于 turn_usage.model 分析事实字段，严禁回写 sessions.model）：
 * - 拒绝空串与历史占位文案
 * - 解码 opaque JSON 二元组，杜绝同模型统计分裂
 */
export function normalizeTurnUsageModel(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || LEGACY_UNRECORDED_LABELS.has(trimmed.toLowerCase())) return undefined;
  const decoded = formatModelDisplayId(trimmed).trim();
  if (!decoded || LEGACY_UNRECORDED_LABELS.has(decoded.toLowerCase())) return undefined;
  return decoded;
}

function collectOptionEntries(rawOptions: unknown): Array<{ value: string; name?: string }> {
  if (!Array.isArray(rawOptions)) return [];
  const entries: Array<{ value: string; name?: string }> = [];
  for (const item of rawOptions) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (Array.isArray(rec.options)) {
      entries.push(...collectOptionEntries(rec.options));
      continue;
    }
    const value = typeof rec.value === 'string' ? rec.value.trim() : '';
    if (!value) continue;
    const name = typeof rec.name === 'string' ? rec.name.trim() : undefined;
    entries.push({ value, ...(name ? { name } : {}) });
  }
  return entries;
}

function stripClaudeSlotSuffix(name: string): string {
  let cleaned = name.trim();
  let prev = '';
  while (cleaned !== prev) {
    prev = cleaned;
    cleaned = cleaned.replace(/\s*\((?:opus|sonnet|haiku|default|recommended)\)\s*$/i, '').trim();
  }
  return cleaned;
}

export function isClaudeSlotAlias(value: string | undefined): boolean {
  if (!value) return false;
  return CLAUDE_SLOT_ALIASES.has(value.trim().toLowerCase());
}

/**
 * 从 ACP configOptions 中提取模型项的原始 wire `currentValue`（不做解码或别名展开），
 * 仅供驱动层 `getCurrentModel()` 在未显式配置 `agent.model` 时回退使用，保持 Single Invariant。
 */
export function extractWireModelFromConfigOptions(
  configOptions: readonly Record<string, unknown>[] | undefined | null
): string | undefined {
  if (!Array.isArray(configOptions)) return undefined;
  const modelOption = configOptions.find(opt => opt && typeof opt === 'object' && (opt.id === 'model' || opt.category === 'model'));
  const current = typeof modelOption?.currentValue === 'string' ? modelOption.currentValue.trim() : '';
  return current || undefined;
}

/**
 * 根据 Claude 环境变量与默认模型配置，将槽位别名（opus / sonnet / haiku / default）解析为真实上游模型 ID。
 * 纯函数实现（零 Node 依赖），前后端均可安全引入。
 */
export function resolveClaudeSlotFromEnv(
  alias: string | undefined,
  envMap: Record<string, unknown>,
  fallbackModel?: unknown
): string | undefined {
  const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  const lower = alias?.trim().toLowerCase();
  if (lower === 'sonnet') {
    return str(envMap.ANTHROPIC_DEFAULT_SONNET_MODEL) ?? str(envMap.ANTHROPIC_MODEL);
  }
  if (lower === 'opus') {
    return str(envMap.ANTHROPIC_DEFAULT_OPUS_MODEL) ?? str(envMap.ANTHROPIC_MODEL);
  }
  if (lower === 'haiku') {
    return str(envMap.ANTHROPIC_DEFAULT_HAIKU_MODEL)
      ?? str(envMap.ANTHROPIC_SMALL_FAST_MODEL)
      ?? str(envMap.ANTHROPIC_MODEL);
  }
  return str(envMap.ANTHROPIC_MODEL)
    ?? str(envMap.ANTHROPIC_DEFAULT_SONNET_MODEL)
    ?? str(envMap.ANTHROPIC_DEFAULT_OPUS_MODEL)
    ?? str(envMap.ANTHROPIC_DEFAULT_HAIKU_MODEL)
    ?? str(envMap.ANTHROPIC_SMALL_FAST_MODEL)
    ?? str(fallbackModel);
}

function resolveAliasCandidate(
  candidate: string,
  configOptions: readonly Record<string, unknown>[] | undefined | null,
  agentId: string | null | undefined,
  slotResolver?: (alias: string) => string | undefined
): string | undefined {
  const normalizedAgent = agentId?.trim().toLowerCase() ?? '';
  const lowerCandidate = candidate.toLowerCase();
  const isClaudeAgent = normalizedAgent === 'claude' || normalizedAgent.startsWith('claude-') || normalizedAgent.startsWith('cc-');

  if ((isClaudeAgent || !normalizedAgent) && CLAUDE_SLOT_ALIASES.has(lowerCandidate)) {
    const modelOption = Array.isArray(configOptions)
      ? configOptions.find(opt => opt && typeof opt === 'object' && (opt.id === 'model' || opt.category === 'model'))
      : undefined;
    const entries = collectOptionEntries(modelOption?.options);
    const matched = entries.find(entry => entry.value === candidate)
      ?? entries.find(entry => entry.value.toLowerCase() === lowerCandidate);
    if (matched?.name) {
      const stripped = stripClaudeSlotSuffix(matched.name);
      if (stripped && !GENERIC_SLOT_NAMES.has(stripped.toLowerCase())) {
        return normalizeTurnUsageModel(stripped);
      }
    }
    if (slotResolver) {
      const resolved = slotResolver(lowerCandidate);
      const normalized = normalizeTurnUsageModel(resolved);
      if (normalized && !GENERIC_SLOT_NAMES.has(normalized.toLowerCase())) {
        return normalized;
      }
    }
    // 未能解析的纯 'default' 不应污染为字面量 'default'
    if (lowerCandidate === 'default') return undefined;
  }

  return normalizeTurnUsageModel(candidate);
}

/**
 * 从 ACP configOptions 与 fallbackModelId（如 acpx.current_model_id / models.currentModelId）
 * 解析单轮实际生效的真实模型 ID，妥善解开 Claude 槽位别名（opus/sonnet/haiku/default）。
 *
 * 仅用于 turn_usage.model 统计归因，绝不可回写 sessions.model 或发往 ACP set_config_option。
 */
export function resolveEffectiveModelFromConfigOptions(
  configOptions: readonly Record<string, unknown>[] | undefined | null,
  fallbackModelId?: string | null,
  agentId?: string | null,
  slotResolver?: (alias: string) => string | undefined
): string | undefined {
  const optionCurrentValue = extractWireModelFromConfigOptions(configOptions) ?? '';
  const fallbackTrimmed = typeof fallbackModelId === 'string' ? fallbackModelId.trim() : '';
  const candidate = optionCurrentValue || fallbackTrimmed;
  if (!candidate) return undefined;
  return resolveAliasCandidate(candidate, configOptions, agentId, slotResolver);
}

/**
 * 单轮 turn_usage 落库模型的统一解析链（遵循 PRD 5.2 优先级）：
 * 1. 事件自身携带的 `eventModel`（若为 Claude 槽位别名，按 configOptions + slotResolver 展开）
 * 2. 显式会话模型 / 运行时当前生效模型（configOptions[model] / driver.getCurrentModel / session.model）
 * 3. 都拿不到返回 undefined（落库 NULL，绝不写占位串）
 */
export function resolveUsageModelFromTurn(params: {
  eventModel?: unknown;
  configOptions?: readonly Record<string, unknown>[] | undefined | null;
  driverModel?: string | null;
  sessionModel?: string | null;
  agentId?: string | null;
  slotResolver?: (alias: string) => string | undefined;
}): string | undefined {
  const eventRaw = typeof params.eventModel === 'string' ? params.eventModel.trim() : '';
  if (eventRaw) {
    const resolvedEvent = resolveAliasCandidate(eventRaw, params.configOptions, params.agentId, params.slotResolver);
    if (resolvedEvent) return resolvedEvent;
  }
  const sessionRaw = typeof params.sessionModel === 'string' ? params.sessionModel.trim() : '';
  if (sessionRaw) {
    const resolvedSession = resolveAliasCandidate(sessionRaw, params.configOptions, params.agentId, params.slotResolver);
    if (resolvedSession) return resolvedSession;
  }
  const driverRaw = typeof params.driverModel === 'string' ? params.driverModel.trim() : '';
  if (driverRaw) {
    const resolvedDriver = resolveAliasCandidate(driverRaw, params.configOptions, params.agentId, params.slotResolver);
    if (resolvedDriver) return resolvedDriver;
  }
  return resolveEffectiveModelFromConfigOptions(params.configOptions, undefined, params.agentId, params.slotResolver);
}
