/**
 * Token 缓存命中率归一化计算。
 *
 * 不同运行时 / 上游协议对 `inputTokens` 是否包含 `cacheReadTokens` 存在两种口径：
 * - 分离式（exclusive）：ACP、acpx-backfill、Claude/Qoder、Antigravity、Kimi、OMP/Pi、Droid、Copilot 等，
 *   `inputTokens` 仅计未命中缓存的新输入，`totalTokens = input + output + cacheRead + cacheWrite`；
 *   此时总输入 = `inputTokens + cacheReadTokens + cacheWriteTokens`。
 * - 包含式（inclusive）：Codex/Trae JSONL、Grok JSONL、Qwen/Gemini usageMetadata 等，
 *   `inputTokens` 已包含 `cacheReadTokens`，`totalTokens = input + output`（或 `+ thought`）；
 *   此时总输入 = `inputTokens`（或 `inputTokens + cacheWriteTokens`）。
 *
 * 通过比对 `totalTokens` 与两种口径的误差（并结合 `cacheReadTokens > inputTokens` 必然分离的数学约束），
 * 自动识别单轮或同口径汇总的真实总输入 token 数，并严格将结果夹紧在 `[0, 100]`。
 */

export interface CacheHitTokenInput {
  inputTokens: number;
  outputTokens?: number;
  cacheReadTokens: number;
  cacheWriteTokens?: number;
  thoughtTokens?: number;
  totalTokens?: number;
  /**
   * 后端按单轮 SQL 归一化后汇总得到的总输入 token 数；
   * 传入时优先采用，避免跨多运行时混合汇总时因口径混杂失真。
   */
  totalInputTokens?: number | null;
  /** 可选：后端直接算好的缓存命中率（0~100）。 */
  cacheHitRate?: number | null;
}

export interface CacheHitStats {
  /** 缓存命中率百分比（0 ~ 100，保留 1 位小数）；无缓存读数据时为 null。 */
  rate: number | null;
  /** 缓存读取（命中）token 数。 */
  cacheReadTokens: number;
  /** 缓存写入（创建）token 数。 */
  cacheWriteTokens: number;
  /** 归一化后的总输入 token 数（含缓存命中部分）。 */
  totalInputTokens: number;
  /** 识别到的输入口径。 */
  inputSemantics: 'inclusive' | 'exclusive';
}

function toNonNegNumber(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function clampRate(value: number): number | null {
  if (!Number.isFinite(value)) return null;
  const clamped = Math.min(100, Math.max(0, value));
  return Math.round(clamped * 10) / 10;
}

export function computeCacheHitStats(input: CacheHitTokenInput): CacheHitStats {
  const inp = toNonNegNumber(input.inputTokens);
  const out = toNonNegNumber(input.outputTokens);
  const cr = toNonNegNumber(input.cacheReadTokens);
  const cw = toNonNegNumber(input.cacheWriteTokens);
  const th = toNonNegNumber(input.thoughtTokens);
  const tot = toNonNegNumber(input.totalTokens);

  let inputSemantics: 'inclusive' | 'exclusive' = 'exclusive';
  let totalInputTokens = inp + cr + cw;

  const explicitTotalInput = typeof input.totalInputTokens === 'number' && Number.isFinite(input.totalInputTokens) && input.totalInputTokens > 0
    ? input.totalInputTokens
    : null;

  if (explicitTotalInput !== null) {
    totalInputTokens = Math.max(cr, explicitTotalInput);
    if (cr > 0 && totalInputTokens < inp + cr) {
      inputSemantics = 'inclusive';
    }
  } else if (cr > 0 && inp >= cr && tot > 0) {
    const exclErr = Math.min(
      Math.abs(tot - (inp + out + cr + cw)),
      Math.abs(tot - (inp + out + cr + cw + th))
    );
    const inclWithCwErr = Math.min(
      Math.abs(tot - (inp + out + cw)),
      Math.abs(tot - (inp + out + cw + th))
    );
    const inclNoCwErr = Math.min(
      Math.abs(tot - (inp + out)),
      Math.abs(tot - (inp + out + th))
    );
    const inclErr = Math.min(inclWithCwErr, inclNoCwErr);

    if (inclErr < exclErr) {
      inputSemantics = 'inclusive';
      totalInputTokens = cw > 0 && inp >= cr + cw && inclNoCwErr < inclWithCwErr
        ? inp
        : inp + cw;
    }
  }

  if (cr > 0 && totalInputTokens < cr) {
    totalInputTokens = cr;
  }

  let rate: number | null = null;
  if (cr > 0 && totalInputTokens > 0) {
    if (typeof input.cacheHitRate === 'number' && Number.isFinite(input.cacheHitRate)) {
      rate = clampRate(input.cacheHitRate);
    } else {
      rate = clampRate((cr / totalInputTokens) * 100);
    }
  }

  return {
    rate,
    cacheReadTokens: cr,
    cacheWriteTokens: cw,
    totalInputTokens,
    inputSemantics
  };
}

export function formatCacheHitRate(rate: number | null | undefined): string | null {
  if (typeof rate !== 'number' || !Number.isFinite(rate)) return null;
  const clamped = Math.min(100, Math.max(0, Math.round(rate * 10) / 10));
  return `${clamped.toFixed(1)}%`;
}
