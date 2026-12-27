import { USAGE_OTHER_MODEL_KEY, USAGE_UNRECORDED_MODEL_KEY } from '@agent-dock/agent-dock-shared';
import type { UsageChartPalette } from '../charts/chart-theme';
import type { UsageCompositionSlice } from '../api';

const CHART_VAR_NAMES = [
  '--chart-1',
  '--chart-2',
  '--chart-3',
  '--chart-4',
  '--chart-5',
  '--chart-6'
] as const;

export const UNRECORDED_STRIPE_BACKGROUND =
  'repeating-linear-gradient(135deg, rgb(var(--chart-unrecorded)), rgb(var(--chart-unrecorded)) 3px, rgb(var(--zinc-400) / 0.35) 3px, rgb(var(--zinc-400) / 0.35) 5px)';

export interface UsageColorAssignment {
  /** 返回 ECharts 可直接使用的计算后 rgb(...) 字符串 */
  chartColor(key: string, kind?: 'item' | 'other' | 'unrecorded'): string;
  /** 返回 DOM 行内样式可用的 CSS 变量表达式 rgb(var(--chart-*)) */
  cssColor(key: string, kind?: 'item' | 'other' | 'unrecorded'): string;
  /** 返回该 key 的系列序号（0..5），未命中/特殊项返回 -1 */
  rankIndex(key: string): number;
}

/**
 * 基于当前时间范围（不含交叉过滤）的构成排名建立稳定配色映射：
 * 同一模型 / Agent / 项目在趋势图、环形图、结构条与表格圆点中使用完全一致的颜色，
 * 点击交叉过滤时颜色绝不漂移。
 */
export function buildUsageColorMap(
  slices: readonly Pick<UsageCompositionSlice, 'key' | 'kind'>[],
  palette: UsageChartPalette
): UsageColorAssignment {
  const rankByKey = new Map<string, number>();
  let idx = 0;
  for (const slice of slices) {
    if (slice.kind === 'other' || slice.kind === 'unrecorded') continue;
    if (!rankByKey.has(slice.key)) {
      rankByKey.set(slice.key, idx);
      idx += 1;
    }
  }

  const resolveIdx = (key: string): number => {
    const known = rankByKey.get(key);
    if (known !== undefined) return known;
    let hash = 0;
    for (let i = 0; i < key.length; i += 1) {
      hash = ((hash * 31) + key.charCodeAt(i)) >>> 0;
    }
    return hash % CHART_VAR_NAMES.length;
  };

  return {
    rankIndex(key: string): number {
      return rankByKey.get(key) ?? -1;
    },
    chartColor(key: string, kind?: 'item' | 'other' | 'unrecorded'): string {
      if (kind === 'unrecorded' || key === USAGE_UNRECORDED_MODEL_KEY) {
        return palette.unrecordedColor;
      }
      if (kind === 'other' || key === USAGE_OTHER_MODEL_KEY) {
        return palette.otherColor;
      }
      const slot = resolveIdx(key) % palette.seriesColors.length;
      return palette.seriesColors[slot] ?? palette.seriesColors[0]!;
    },
    cssColor(key: string, kind?: 'item' | 'other' | 'unrecorded'): string {
      if (kind === 'unrecorded' || key === USAGE_UNRECORDED_MODEL_KEY) {
        return 'rgb(var(--chart-unrecorded))';
      }
      if (kind === 'other' || key === USAGE_OTHER_MODEL_KEY) {
        return 'rgb(var(--chart-other))';
      }
      const slot = resolveIdx(key) % CHART_VAR_NAMES.length;
      return `rgb(var(${CHART_VAR_NAMES[slot]}))`;
    }
  };
}

export function buildUnrecordedDecal(palette: UsageChartPalette) {
  return {
    symbol: 'rect',
    dashArrayX: [1, 0],
    dashArrayY: [2, 3],
    rotation: Math.PI / 4,
    color: palette.unrecordedStripeColor
  };
}
