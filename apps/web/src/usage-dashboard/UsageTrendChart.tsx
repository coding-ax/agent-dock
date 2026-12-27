import { useMemo, useRef, useState } from 'react';
import type { EChartsCoreOption } from 'echarts/core';
import type { UsageGranularity, UsageGranularityParam, UsageInsights } from '../api';
import type { UsageChartPalette } from '../charts/chart-theme';
import { useEChart } from '../charts/useEChart';
import { CompactSelect } from '../CompactSelect';
import { UsageSegmented } from './UsageSegmented';
import {
  escapeHtml,
  formatBucketAxisLabel,
  formatBucketTooltipTitle,
  formatPercent,
  formatUsageTokens,
  getAllowedGranularities,
  localizeSliceLabel,
  resolveBucketDrilldown,
  type BiTranslator
} from './usage-format';
import { buildUnrecordedDecal, type UsageColorAssignment } from './usage-colors';

type TrendMode = 'model' | 'agent' | 'type';

export function UsageTrendChart({
  insights,
  from,
  to,
  granularityParam,
  onChangeGranularity,
  onDrilldown,
  palette,
  modelColorMap,
  agentColorMap,
  reducedMotion,
  isPhone,
  L
}: {
  insights: UsageInsights;
  from?: string;
  to?: string;
  granularityParam: UsageGranularityParam;
  onChangeGranularity(next: UsageGranularity): void;
  onDrilldown(drill: { from: string; to: string; nextGranularity: UsageGranularity }): void;
  palette: UsageChartPalette;
  modelColorMap: UsageColorAssignment;
  agentColorMap: UsageColorAssignment;
  reducedMotion: boolean;
  isPhone: boolean;
  L: BiTranslator;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [mode, setMode] = useState<TrendMode>('model');
  const buckets = insights.range.buckets;
  const activeGranularity = insights.range.granularity;

  const allowedGranularities = useMemo(() => {
    const inferredSpan = buckets.length > 0 && activeGranularity === 'day'
      ? buckets.length
      : activeGranularity === 'week'
        ? buckets.length * 7
        : activeGranularity === 'month'
          ? buckets.length * 30
          : undefined;
    return getAllowedGranularities(from, to, inferredSpan);
  }, [from, to, buckets.length, activeGranularity]);

  const showGranularityToggle = allowedGranularities.length > 1;
  const selectedGranularity: UsageGranularity = granularityParam === 'auto'
    ? activeGranularity
    : allowedGranularities.includes(granularityParam)
      ? granularityParam
      : activeGranularity;

  const option = useMemo<EChartsCoreOption>(() => {
    const axisLabels = buckets.map(b => formatBucketAxisLabel(b, activeGranularity));
    const decal = buildUnrecordedDecal(palette);

    type RawBarSeries = {
      key: string;
      name: string;
      values: number[];
      color: string;
      isUnrecorded?: boolean;
    };

    let barSeriesList: RawBarSeries[];
    if (mode === 'model') {
      barSeriesList = insights.series.byModel.map(s => ({
        key: s.key,
        name: localizeSliceLabel(s, L),
        values: s.values,
        color: modelColorMap.chartColor(s.key, s.kind),
        isUnrecorded: s.kind === 'unrecorded'
      }));
    } else if (mode === 'agent') {
      barSeriesList = insights.series.byAgent.map(s => ({
        key: s.key,
        name: localizeSliceLabel(s, L),
        values: s.values,
        color: agentColorMap.chartColor(s.key, s.kind)
      }));
    } else {
      const bt = insights.series.byTokenType;
      barSeriesList = [
        { key: 'fresh', name: L('新输入', 'New Input'), values: bt.freshInput, color: palette.seriesColors[1]! },
        { key: 'cacheRead', name: L('缓存读', 'Cache Read'), values: bt.cacheRead, color: palette.seriesColors[2]! },
        { key: 'cacheWrite', name: L('缓存写', 'Cache Write'), values: bt.cacheWrite, color: palette.seriesColors[2]! },
        { key: 'output', name: L('输出', 'Output'), values: bt.output, color: palette.seriesColors[0]! },
        { key: 'thought', name: L('思考', 'Thinking'), values: bt.thought, color: palette.seriesColors[3]! }
      ].filter(s => s.values.some(v => v > 0));
    }

    // 计算每个桶中位于堆叠最顶层的非零序列，仅给该柱顶加圆角 [3,3,0,0]
    const topNonZeroIdxByBucket = buckets.map((_, bIdx) => {
      for (let sIdx = barSeriesList.length - 1; sIdx >= 0; sIdx -= 1) {
        if ((barSeriesList[sIdx]!.values[bIdx] ?? 0) > 0) return sIdx;
      }
      return -1;
    });

    const echartsSeries: Array<Record<string, unknown>> = barSeriesList.map((s, sIdx) => ({
      name: s.name,
      type: 'bar',
      stack: 'total',
      barMaxWidth: 28,
      emphasis: { focus: 'series' },
      itemStyle: {
        color: s.color,
        ...(s.key === 'cacheWrite' ? { opacity: 0.5 } : {}),
        ...(s.isUnrecorded ? { decal } : {})
      },
      animationDelay: reducedMotion ? 0 : () => sIdx * 12,
      data: s.values.map((val, bIdx) => {
        const isTop = topNonZeroIdxByBucket[bIdx] === sIdx;
        if (!isTop) return val;
        return {
          value: val,
          itemStyle: { borderRadius: [3, 3, 0, 0] }
        };
      })
    }));

    const showCacheLine = mode === 'type' && insights.series.cacheHitRate.some(v => v !== null);
    if (showCacheLine) {
      echartsSeries.push({
        name: L('缓存命中率', 'Cache Hit'),
        type: 'line',
        yAxisIndex: 1,
        smooth: 0.25,
        showSymbol: false,
        connectNulls: true,
        lineStyle: { width: 1.5, color: palette.success },
        itemStyle: { color: palette.success },
        data: insights.series.cacheHitRate
      });
    }

    const canDrill = activeGranularity !== 'hour';

    return {
      animation: !reducedMotion,
      animationDuration: reducedMotion ? 0 : 480,
      animationEasing: 'cubicOut',
      animationDurationUpdate: reducedMotion ? 0 : 360,
      animationEasingUpdate: 'cubicOut',
      tooltip: {
        trigger: 'axis',
        confine: true,
        backgroundColor: palette.tooltipBg,
        borderColor: palette.tooltipBorder,
        borderWidth: 1,
        padding: [8, 10],
        textStyle: {
          color: palette.textPrimary,
          fontSize: 12,
          fontFamily: 'inherit'
        },
        axisPointer: {
          type: 'shadow',
          shadowStyle: { color: palette.gridLine }
        },
        formatter: (rawParams: unknown) => {
          const list = Array.isArray(rawParams) ? rawParams as Array<{ dataIndex?: number; seriesName?: string; seriesType?: string; value?: unknown; color?: string }> : [];
          if (!list.length) return '';
          const bIdx = list[0]?.dataIndex ?? 0;
          const bucket = buckets[bIdx] ?? '';
          const title = formatBucketTooltipTitle(bucket, activeGranularity, L);
          const barItems = list
            .filter(item => item.seriesType === 'bar')
            .map(item => ({
              name: item.seriesName ?? '',
              value: typeof item.value === 'number' ? item.value : 0,
              color: typeof item.color === 'string' ? item.color : palette.seriesColors[0]!
            }))
            .filter(item => item.value > 0)
            .sort((a, b) => b.value - a.value);

          const totalVal = barItems.reduce((sum, item) => sum + item.value, 0);
          const turns = insights.series.turns[bIdx] ?? 0;
          const hit = insights.series.cacheHitRate[bIdx];

          const rows = barItems.slice(0, 4).map(item => {
            const pct = totalVal > 0 ? `${Math.round((item.value / totalVal) * 100)}%` : '0%';
            return `<div style="display:flex;align-items:center;justify-content:space-between;gap:14px;line-height:1.55;font-variant-numeric:tabular-nums">
              <span style="display:inline-flex;align-items:center;gap:6px;max-width:168px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">
                <span style="width:7px;height:7px;border-radius:999px;flex-shrink:0;background:${escapeHtml(item.color)}"></span>
                <span>${escapeHtml(item.name)}</span>
              </span>
              <span style="display:inline-flex;gap:8px;flex-shrink:0">
                <strong>${escapeHtml(formatUsageTokens(item.value))}</strong>
                <span style="color:${escapeHtml(palette.textMuted)};min-width:28px;text-align:right">${pct}</span>
              </span>
            </div>`;
          });

          const footerParts = [L(`${turns} 轮`, `${turns} turns`)];
          if (hit !== null && hit !== undefined) {
            footerParts.push(L(`缓存命中 ${formatPercent(hit)}`, `Cache hit ${formatPercent(hit)}`));
          }

          return `<div style="min-width:200px;font-variant-numeric:tabular-nums">
            <div style="display:flex;justify-content:space-between;gap:12px;font-weight:600;margin-bottom:4px">
              <span>${escapeHtml(title)}</span>
              <span>${escapeHtml(formatUsageTokens(totalVal))}</span>
            </div>
            ${rows.join('')}
            <div style="margin-top:5px;padding-top:4px;border-top:1px solid ${escapeHtml(palette.tooltipBorder)};font-size:11px;color:${escapeHtml(palette.textMuted)}">
              ${escapeHtml(footerParts.join(' · '))}
            </div>
          </div>`;
        }
      },
      legend: {
        bottom: 0,
        left: 0,
        type: 'scroll',
        selectedMode: true,
        itemWidth: 8,
        itemHeight: 8,
        icon: 'circle',
        itemGap: 12,
        pageIconColor: palette.textPrimary,
        pageIconInactiveColor: palette.axisLine,
        pageIconSize: 10,
        pageTextStyle: {
          color: palette.textMuted,
          fontSize: 11
        },
        textStyle: {
          color: palette.textMuted,
          fontSize: 11
        }
      },
      grid: {
        top: 10,
        right: showCacheLine ? 40 : 8,
        bottom: 28,
        left: 4,
        containLabel: true
      },
      xAxis: {
        type: 'category',
        data: axisLabels,
        axisLine: { lineStyle: { color: palette.axisLine } },
        axisTick: { show: false },
        axisLabel: {
          color: palette.textMuted,
          fontSize: 11,
          hideOverlap: true,
          ...(isPhone ? { interval: 'auto' } : {})
        },
        triggerEvent: canDrill
      },
      yAxis: showCacheLine
        ? [
            {
              type: 'value',
              splitNumber: 3,
              axisLine: { show: false },
              axisTick: { show: false },
              splitLine: { lineStyle: { color: palette.gridLine, type: 'dashed' } },
              axisLabel: {
                color: palette.textMuted,
                fontSize: 11,
                formatter: (v: number) => formatUsageTokens(v)
              }
            },
            {
              type: 'value',
              min: 0,
              max: 100,
              splitNumber: 2,
              axisLine: { show: false },
              axisTick: { show: false },
              splitLine: { show: false },
              axisLabel: {
                color: palette.textMuted,
                fontSize: 11,
                formatter: (v: number) => `${v}%`
              }
            }
          ]
        : {
            type: 'value',
            splitNumber: 3,
            axisLine: { show: false },
            axisTick: { show: false },
            splitLine: { lineStyle: { color: palette.gridLine, type: 'dashed' } },
            axisLabel: {
              color: palette.textMuted,
              fontSize: 11,
              formatter: (v: number) => formatUsageTokens(v)
            }
          },
      series: echartsSeries
    };
  }, [buckets, activeGranularity, mode, insights.series, palette, modelColorMap, agentColorMap, reducedMotion, isPhone, L]);

  useEChart({
    containerRef,
    option,
    notMerge: true,
    onGridClick: xIndex => {
      if (xIndex < 0 || xIndex >= buckets.length) return;
      const bucket = buckets[xIndex];
      if (!bucket) return;
      const drill = resolveBucketDrilldown(bucket, activeGranularity);
      if (drill) onDrilldown(drill);
    }
  });

  const granularityLabel = (g: UsageGranularity) => {
    switch (g) {
      case 'hour': return L('时', 'H');
      case 'day': return L('日', 'D');
      case 'week': return L('周', 'W');
      case 'month': return L('月', 'M');
    }
  };

  const modeLabel = (m: TrendMode) => {
    switch (m) {
      case 'model': return L('模型', 'Model');
      case 'agent': return 'Agent';
      case 'type': return L('类型', 'Type');
    }
  };

  const mobileSelectValue = `${mode}:${selectedGranularity}`;
  const mobileOptions = useMemo(() => {
    const modes: TrendMode[] = ['model', 'agent', 'type'];
    const grans = showGranularityToggle ? allowedGranularities : [selectedGranularity];
    return modes.flatMap(m =>
      grans.map(g => ({
        value: `${m}:${g}`,
        label: showGranularityToggle ? `${modeLabel(m)} · ${granularityLabel(g)}` : modeLabel(m)
      }))
    );
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showGranularityToggle, allowedGranularities, selectedGranularity, L]);

  return (
    <section aria-label={L('用量趋势', 'Usage Trend')} data-testid="usage-trend-section" className="min-w-0">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-[13px] font-semibold text-zinc-800">
          {L('用量趋势', 'Usage Trend')}
        </h3>
        {isPhone ? (
          <div className="w-[152px]">
            <CompactSelect
              size="sm"
              value={mobileSelectValue}
              placeholder={L('视角', 'View')}
              disabledText={L('无选项', 'None')}
              options={mobileOptions}
              onChange={val => {
                const [nextMode, nextGran] = val.split(':') as [TrendMode, UsageGranularity];
                if (nextMode) setMode(nextMode);
                if (nextGran && showGranularityToggle) onChangeGranularity(nextGran);
              }}
            />
          </div>
        ) : (
          <div className="flex items-center gap-2">
            <UsageSegmented
              size="xs"
              ariaLabel={L('趋势分组', 'Trend breakdown')}
              value={mode}
              onChange={setMode}
              options={[
                { value: 'model', label: L('模型', 'Model') },
                { value: 'agent', label: 'Agent' },
                { value: 'type', label: L('类型', 'Type') }
              ]}
            />
            {showGranularityToggle && (
              <UsageSegmented
                size="xs"
                ariaLabel={L('时间粒度', 'Granularity')}
                value={selectedGranularity}
                onChange={onChangeGranularity}
                options={allowedGranularities.map(g => ({
                  value: g,
                  label: granularityLabel(g)
                }))}
              />
            )}
          </div>
        )}
      </div>

      <div
        ref={containerRef}
        data-testid="usage-trend-chart"
        className={`w-full min-w-0 ${isPhone ? 'h-[200px]' : 'h-[240px]'} ${activeGranularity !== 'hour' ? 'cursor-pointer' : ''}`}
        role="img"
        aria-label={L('用量趋势堆叠柱状图', 'Stacked token usage trend chart')}
      />
    </section>
  );
}
