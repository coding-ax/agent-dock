import { describe, expect, it } from 'vitest';
import { computeCacheHitStats, formatCacheHitRate } from './cache-hit-rate.js';

describe('缓存命中率归一化计算（computeCacheHitStats）', () => {
  it('分离式口径（ACP / Claude / Antigravity / OMP 等）：总输入 = input + cacheRead + cacheWrite', () => {
    // Claude ACP：cacheRead 远大于 input
    const claudeAcp = computeCacheHitStats({
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 850,
      cacheWriteTokens: 0,
      totalTokens: 1000
    });
    expect(claudeAcp).toEqual({
      rate: 89.5,
      cacheReadTokens: 850,
      cacheWriteTokens: 0,
      totalInputTokens: 950,
      inputSemantics: 'exclusive'
    });

    // Claude JSONL（含 cacheWrite）
    const claudeJsonl = computeCacheHitStats({
      inputTokens: 1200,
      outputTokens: 340,
      cacheReadTokens: 500,
      cacheWriteTokens: 100,
      totalTokens: 2140
    });
    expect(claudeJsonl.inputSemantics).toBe('exclusive');
    expect(claudeJsonl.totalInputTokens).toBe(1800);
    expect(claudeJsonl.rate).toBe(27.8);

    // 分离式且 totalTokens 额外加了 thoughtTokens
    const agySample = computeCacheHitStats({
      inputTokens: 48_000,
      outputTokens: 12_500,
      cacheReadTokens: 32_000,
      cacheWriteTokens: 0,
      thoughtTokens: 4_200,
      totalTokens: 96_700
    });
    expect(agySample.inputSemantics).toBe('exclusive');
    expect(agySample.totalInputTokens).toBe(80_000);
    expect(agySample.rate).toBe(40);
  });

  it('包含式口径（Codex / Trae / Grok / Qwen Sidecar）：自动识别 inputTokens 已含 cacheReadTokens', () => {
    // Codex / Trae JSONL: total = input + output
    const codex = computeCacheHitStats({
      inputTokens: 900,
      outputTokens: 210,
      cacheReadTokens: 300,
      cacheWriteTokens: 0,
      thoughtTokens: 60,
      totalTokens: 1110
    });
    expect(codex.inputSemantics).toBe('inclusive');
    expect(codex.totalInputTokens).toBe(900);
    expect(codex.rate).toBe(33.3);

    // Grok JSONL
    const grok = computeCacheHitStats({
      inputTokens: 22_919,
      outputTokens: 41,
      cacheReadTokens: 1_664,
      cacheWriteTokens: 0,
      thoughtTokens: 31,
      totalTokens: 22_960
    });
    expect(grok.inputSemantics).toBe('inclusive');
    expect(grok.totalInputTokens).toBe(22_919);
    expect(grok.rate).toBe(7.3);

    // Qwen / Gemini usageMetadata（含 thoughtsTokenCount 单独计入 total 的变体）
    const qwen = computeCacheHitStats({
      inputTokens: 700,
      outputTokens: 150,
      cacheReadTokens: 200,
      cacheWriteTokens: 0,
      thoughtTokens: 40,
      totalTokens: 890
    });
    expect(qwen.inputSemantics).toBe('inclusive');
    expect(qwen.totalInputTokens).toBe(700);
    expect(qwen.rate).toBe(28.6);

    // 100% 命中（包含式）vs 50% 命中（分离式）
    expect(computeCacheHitStats({
      inputTokens: 1000,
      outputTokens: 100,
      cacheReadTokens: 1000,
      totalTokens: 1100
    })).toMatchObject({ inputSemantics: 'inclusive', totalInputTokens: 1000, rate: 100 });

    expect(computeCacheHitStats({
      inputTokens: 1000,
      outputTokens: 100,
      cacheReadTokens: 1000,
      totalTokens: 2100
    })).toMatchObject({ inputSemantics: 'exclusive', totalInputTokens: 2000, rate: 50 });
  });

  it('无缓存读数据或 0 输入时优雅降级返回 null，绝不误报 0% 或 NaN', () => {
    expect(computeCacheHitStats({ inputTokens: 0, cacheReadTokens: 0 }).rate).toBeNull();
    expect(computeCacheHitStats({ inputTokens: 5000, outputTokens: 200, cacheReadTokens: 0, totalTokens: 5200 }).rate).toBeNull();
    expect(computeCacheHitStats({ inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 5000, totalTokens: 5100 }).rate).toBeNull();
    expect(computeCacheHitStats({ inputTokens: Number.NaN, cacheReadTokens: Number.NaN, totalTokens: Number.POSITIVE_INFINITY }).rate).toBeNull();
  });

  it('超界与异常值保护：严格钳位到 [0, 100]，不出现 >100% 或负数', () => {
    const clampedHigh = computeCacheHitStats({
      inputTokens: 100,
      cacheReadTokens: 500,
      totalInputTokens: 200,
      cacheHitRate: 180
    });
    expect(clampedHigh.totalInputTokens).toBe(500);
    expect(clampedHigh.rate).toBe(100);

    const clampedLow = computeCacheHitStats({
      inputTokens: 100,
      cacheReadTokens: 50,
      cacheHitRate: -12
    });
    expect(clampedLow.rate).toBe(0);

    expect(formatCacheHitRate(null)).toBeNull();
    expect(formatCacheHitRate(undefined)).toBeNull();
    expect(formatCacheHitRate(Number.NaN)).toBeNull();
    expect(formatCacheHitRate(96.64)).toBe('96.6%');
    expect(formatCacheHitRate(125)).toBe('100.0%');
    expect(formatCacheHitRate(-5)).toBe('0.0%');
  });
});
