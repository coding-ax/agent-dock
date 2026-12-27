import type { UsageGranularity, UsageGranularityParam, UsageSliceBase } from '../api';

export type UsageRangePreset = 'today' | '7d' | '30d' | 'all' | 'custom';

export interface UsageDashboardFilter {
  preset: UsageRangePreset;
  from?: string;
  to?: string;
  agentId?: string;
  modelKey?: string;
  project?: string;
  granularity: UsageGranularityParam;
}

export type BiTranslator = (zh: string, en: string) => string;

export function localDateInputValue(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function computePresetDates(preset: Exclude<UsageRangePreset, 'custom'>, now = new Date()): { from?: string; to?: string } {
  if (preset === 'all') return {};
  const to = localDateInputValue(now);
  if (preset === 'today') return { from: to, to };
  const days = preset === '7d' ? 7 : 30;
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (days - 1));
  return { from: localDateInputValue(start), to };
}

export function computeRangeSpanDays(from?: string, to?: string): number | null {
  if (!from || !to) return null;
  const start = new Date(`${from}T00:00:00`);
  const end = new Date(`${to}T23:59:59.999`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return null;
  return Math.max(1, Math.round((end.getTime() - start.getTime() + 1) / 86_400_000));
}

/**
 * 仅返回当前跨度下有意义的粒度切换选项；仅有 1 项时前端直接隐藏粒度分段。
 */
export function getAllowedGranularities(from?: string, to?: string, totalBucketsSpanDays?: number): UsageGranularity[] {
  const span = computeRangeSpanDays(from, to) ?? totalBucketsSpanDays;
  if (span === undefined) return ['day', 'week', 'month'];
  if (span <= 1) return ['hour'];
  if (span <= 2) return ['hour', 'day'];
  if (span <= 14) return ['day'];
  if (span <= 62) return ['day', 'week'];
  return ['day', 'week', 'month'];
}

/**
 * 统一大写单位格式化 Token（B / M / K）。
 */
export function formatUsageTokens(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  if (abs < 1_000) return String(Math.round(value));
  if (abs < 1_000_000) {
    const k = value / 1_000;
    return `${k >= 100 ? Math.round(k) : Number(k.toFixed(1))}K`;
  }
  if (abs < 1_000_000_000) {
    const m = value / 1_000_000;
    return `${m >= 100 ? m.toFixed(0) : m.toFixed(1)}M`;
  }
  return `${(value / 1_000_000_000).toFixed(2)}B`;
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms <= 0) return '—';
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  const sec = ms / 1_000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const mins = Math.floor(sec / 60);
  const remSec = Math.round(sec % 60);
  if (remSec === 60) return `${mins + 1}m 0s`;
  return `${mins}m ${remSec}s`;
}

export function formatTps(tps: number | null | undefined): string {
  if (tps === null || tps === undefined || !Number.isFinite(tps) || tps <= 0) return '—';
  return `${tps.toFixed(1)} t/s`;
}

export function formatCost(costUsd: number | null | undefined): string {
  if (costUsd === null || costUsd === undefined || !Number.isFinite(costUsd) || costUsd <= 0) return '—';
  return `$${costUsd.toFixed(costUsd >= 1 ? 2 : 4)}`;
}

export function formatPercent(value: number | null | undefined, digits = 1): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `${value.toFixed(digits)}%`;
}

export function formatSharePercent(share: number | null | undefined): string {
  if (share === null || share === undefined || !Number.isFinite(share)) return '—';
  const pct = share * 100;
  if (pct > 0 && pct < 0.1) return '<0.1%';
  return `${pct.toFixed(1)}%`;
}

export interface DeltaInfo {
  direction: 'up' | 'down' | 'flat';
  text: string;
}

export function formatDeltaPct(current: number | null | undefined, previous: number | null | undefined): DeltaInfo | null {
  if (
    current === null || current === undefined || !Number.isFinite(current)
    || previous === null || previous === undefined || !Number.isFinite(previous)
    || previous <= 0
  ) {
    return null;
  }
  const pct = ((current - previous) / previous) * 100;
  if (Math.abs(pct) < 0.5) return { direction: 'flat', text: '0%' };
  const arrow = pct > 0 ? '▲' : '▼';
  const rounded = Math.abs(pct) >= 100 ? Math.round(Math.abs(pct)) : Math.round(Math.abs(pct));
  return {
    direction: pct > 0 ? 'up' : 'down',
    text: `${arrow}${rounded}%`
  };
}

export function formatDeltaPts(current: number | null | undefined, previous: number | null | undefined): DeltaInfo | null {
  if (
    current === null || current === undefined || !Number.isFinite(current)
    || previous === null || previous === undefined || !Number.isFinite(previous)
  ) {
    return null;
  }
  const diff = current - previous;
  if (Math.abs(diff) < 0.05) return { direction: 'flat', text: '0pt' };
  const arrow = diff > 0 ? '▲' : '▼';
  return {
    direction: diff > 0 ? 'up' : 'down',
    text: `${arrow}${Math.abs(diff).toFixed(1)}pt`
  };
}

export function localizeSliceLabel(slice: Pick<UsageSliceBase, 'kind' | 'label'>, L: BiTranslator): string {
  if (slice.kind === 'unrecorded') return L('未记录模型', 'Model not recorded');
  if (slice.kind === 'other') return L('其他', 'Other');
  return slice.label;
}

export function localizeVariant(variant: string | undefined, L: BiTranslator): string | undefined {
  if (!variant) return undefined;
  const ctxMatch = /^(\d+(?:\.\d+)?[MK])\s*上下文$/i.exec(variant.trim());
  if (ctxMatch) {
    return L(`${ctxMatch[1]!.toUpperCase()} 上下文`, `${ctxMatch[1]!.toUpperCase()} context`);
  }
  return variant;
}

function isoWeekNumber(date: Date): number {
  const target = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const dayNum = target.getUTCDay() || 7;
  target.setUTCDate(target.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(target.getUTCFullYear(), 0, 1));
  return Math.ceil((((target.getTime() - yearStart.getTime()) / 86_400_000) + 1) / 7);
}

export function formatBucketAxisLabel(bucket: string, granularity: UsageGranularity): string {
  if (granularity === 'hour') {
    const parts = bucket.split(' ');
    return parts[1] ?? bucket;
  }
  if (granularity === 'day') {
    return bucket.slice(5);
  }
  if (granularity === 'week') {
    const d = new Date(`${bucket}T00:00:00`);
    if (!Number.isNaN(d.getTime())) {
      return `W${String(isoWeekNumber(d)).padStart(2, '0')}`;
    }
    return bucket.slice(5);
  }
  return bucket;
}

const WEEKDAY_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;
const WEEKDAY_EN = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

export function formatBucketTooltipTitle(bucket: string, granularity: UsageGranularity, L: BiTranslator): string {
  if (granularity === 'hour') {
    return bucket.slice(5);
  }
  if (granularity === 'day') {
    const d = new Date(`${bucket}T00:00:00`);
    if (!Number.isNaN(d.getTime())) {
      const wd = L(WEEKDAY_ZH[d.getDay()]!, WEEKDAY_EN[d.getDay()]!);
      return `${bucket.slice(5)} · ${wd}`;
    }
    return bucket.slice(5);
  }
  if (granularity === 'week') {
    const start = new Date(`${bucket}T00:00:00`);
    if (!Number.isNaN(start.getTime())) {
      const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 6);
      return `${bucket.slice(5)} ~ ${localDateInputValue(end).slice(5)}`;
    }
    return bucket;
  }
  return bucket;
}

/**
 * 计算点击趋势柱时的下钻目标日期范围与下一级粒度。
 */
export function resolveBucketDrilldown(
  bucket: string,
  granularity: UsageGranularity
): { from: string; to: string; nextGranularity: UsageGranularity } | null {
  if (granularity === 'hour') return null;
  if (granularity === 'day') {
    return { from: bucket, to: bucket, nextGranularity: 'hour' };
  }
  if (granularity === 'week') {
    const start = new Date(`${bucket}T00:00:00`);
    if (Number.isNaN(start.getTime())) return null;
    const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 6);
    return { from: bucket, to: localDateInputValue(end), nextGranularity: 'day' };
  }
  // month: YYYY-MM
  const match = /^(\d{4})-(\d{2})$/.exec(bucket);
  if (!match) return null;
  const year = Number(match[1]);
  const monthIdx = Number(match[2]) - 1;
  const end = new Date(year, monthIdx + 1, 0);
  return {
    from: `${bucket}-01`,
    to: localDateInputValue(end),
    nextGranularity: 'week'
  };
}

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
