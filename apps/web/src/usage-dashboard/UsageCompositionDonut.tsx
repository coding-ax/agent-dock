import { useMemo, useRef, useState } from 'react';
import type { EChartsCoreOption } from 'echarts/core';
import { ChevronDown, ChevronRight } from 'lucide-react';
import type { UsageCompositionSlice, UsageDimension } from '../api';
import type { UsageChartPalette } from '../charts/chart-theme';
import { useEChart } from '../charts/useEChart';
import { Disclosure } from '../Disclosure';
import { UsageSegmented } from './UsageSegmented';
import {
  escapeHtml,
  formatCost,
  formatPercent,
  formatSharePercent,
  formatTps,
  formatUsageTokens,
  localizeSliceLabel,
  type BiTranslator
} from './usage-format';
import { buildUnrecordedDecal, UNRECORDED_STRIPE_BACKGROUND, type UsageColorAssignment } from './usage-colors';

type DonutMetric = 'tokens' | 'turns' | 'cost';

export function UsageCompositionDonut({
  composition,
  dimension,
  onChangeDimension,
  activeFilterKeys,
  onToggleFilter,
  palette,
  colorMaps,
  reducedMotion,
  isPhone,
  isTouchOrMobile,
  L
}: {
  composition: Record<UsageDimension, UsageCompositionSlice[]>;
  dimension: UsageDimension;
  onChangeDimension(dim: UsageDimension): void;
  activeFilterKeys: Record<UsageDimension, string | undefined>;
  onToggleFilter(dim: UsageDimension, key: string): void;
  palette: UsageChartPalette;
  colorMaps: Record<UsageDimension, UsageColorAssignment>;
  reducedMotion: boolean;
  isPhone: boolean;
  isTouchOrMobile: boolean;
  L: BiTranslator;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [metric, setMetric] = useState<DonutMetric>('tokens');
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const [otherExpanded, setOtherExpanded] = useState(false);

  const slices = composition[dimension] ?? [];
  const colorMap = colorMaps[dimension];
  const activeKey = activeFilterKeys[dimension];

  const totalCost = useMemo(() => slices.reduce((sum, s) => sum + s.costUsd, 0), [slices]);
  const effectiveMetric: DonutMetric = metric === 'cost' && totalCost <= 0 ? 'tokens' : metric;

  const metricValue = (slice: UsageCompositionSlice): number => {
    if (effectiveMetric === 'turns') return slice.turnCount;
    if (effectiveMetric === 'cost') return slice.costUsd;
    return slice.totalTokens;
  };

  const formatMetricVal = (val: number): string => {
    if (effectiveMetric === 'turns') return L(`${val} 轮`, `${val} turns`);
    if (effectiveMetric === 'cost') return formatCost(val);
    return formatUsageTokens(val);
  };

  const totalMetricVal = useMemo(
    () => slices.reduce((sum, s) => sum + metricValue(s), 0),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [slices, effectiveMetric]
  );

  const otherSlice = useMemo(() => slices.find(s => s.kind === 'other'), [slices]);

  const focusSlice = useMemo(() => {
    if (hoveredKey) {
      const h = slices.find(s => s.key === hoveredKey);
      if (h) return h;
    }
    if (activeKey) {
      const a = slices.find(s => s.key === activeKey);
      if (a) return a;
    }
    if (slices.length === 1) return slices[0];
    return null;
  }, [hoveredKey, activeKey, slices]);

  const itemCountForSublabel = useMemo(() => {
    let count = 0;
    for (const s of slices) {
      if (s.kind === 'other') count += s.members?.length ?? 0;
      else count += 1;
    }
    return count;
  }, [slices]);

  const centerPrimary = focusSlice
    ? formatMetricVal(metricValue(focusSlice))
    : formatMetricVal(totalMetricVal);

  const centerSublabel = useMemo(() => {
    if (focusSlice) {
      const share = totalMetricVal > 0 ? metricValue(focusSlice) / totalMetricVal : focusSlice.share;
      const name = localizeSliceLabel(focusSlice, L);
      return slices.length === 1 ? name : `${name} · ${formatSharePercent(share)}`;
    }
    if (dimension === 'model') return L(`${itemCountForSublabel} 个模型`, `${itemCountForSublabel} models`);
    if (dimension === 'agent') return L(`${itemCountForSublabel} 个 Agent`, `${itemCountForSublabel} Agents`);
    return L(`${itemCountForSublabel} 个项目`, `${itemCountForSublabel} projects`);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusSlice, totalMetricVal, dimension, itemCountForSublabel, slices.length, effectiveMetric, L]);

  const handleSliceActivate = (slice: UsageCompositionSlice) => {
    if (slice.kind === 'other') {
      setOtherExpanded(prev => !prev);
      return;
    }
    if (isTouchOrMobile && hoveredKey !== slice.key && activeKey !== slice.key) {
      setHoveredKey(slice.key);
      return;
    }
    onToggleFilter(dimension, slice.key);
  };

  const option = useMemo<EChartsCoreOption>(() => {
    const decal = buildUnrecordedDecal(palette);
    const dimTargetKey = hoveredKey ?? activeKey ?? null;

    const pieData = slices.map(slice => {
      const val = metricValue(slice);
      const isSelected = Boolean(activeKey && slice.key === activeKey && slice.kind !== 'other');
      const isDimmed = Boolean(dimTargetKey && slice.key !== dimTargetKey);
      return {
        name: localizeSliceLabel(slice, L),
        value: val,
        sliceKey: slice.key,
        selected: isSelected,
        itemStyle: {
          color: colorMap.chartColor(slice.key, slice.kind),
          borderRadius: 3,
          borderColor: palette.surfaceBg,
          borderWidth: 2,
          opacity: isDimmed ? 0.3 : 1,
          ...(slice.kind === 'unrecorded' ? { decal } : {})
        }
      };
    });

    return {
      animation: !reducedMotion,
      animationType: 'expansion',
      animationDuration: reducedMotion ? 0 : 600,
      animationEasing: 'cubicOut',
      animationDurationUpdate: reducedMotion ? 0 : 360,
      animationEasingUpdate: 'cubicOut',
      tooltip: {
        trigger: 'item',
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
        formatter: (raw: unknown) => {
          const params = raw as { dataIndex?: number };
          const slice = typeof params?.dataIndex === 'number' ? slices[params.dataIndex] : undefined;
          if (!slice) return '';
          const title = localizeSliceLabel(slice, L);
          const valStr = formatMetricVal(metricValue(slice));
          const share = totalMetricVal > 0 ? metricValue(slice) / totalMetricVal : slice.share;

          if (slice.kind === 'unrecorded') {
            const agentList = slice.agents?.map(a => a.label).join(L('、', ', ')) ?? '';
            return `<div style="max-width:240px;font-variant-numeric:tabular-nums">
              <div style="display:flex;justify-content:space-between;gap:12px;font-weight:600">
                <span>${escapeHtml(title)}</span>
                <span>${escapeHtml(valStr)}</span>
              </div>
              <div style="margin-top:3px;font-size:11px;color:${escapeHtml(palette.textMuted)}">
                ${escapeHtml(L('这部分记录生成时没有保存模型名', 'Model name was not saved for these turns'))}
              </div>
              ${agentList ? `<div style="margin-top:2px;font-size:11px;color:${escapeHtml(palette.textMuted)}">${escapeHtml(L(`涉及 ${agentList}`, `Agents: ${agentList}`))}</div>` : ''}
            </div>`;
          }

          const line2Left = [
            slice.sublabel && slice.sublabel !== title ? slice.sublabel : '',
            L(`${slice.turnCount} 轮`, `${slice.turnCount} turns`)
          ].filter(Boolean).join(' · ');

          const line3Parts: string[] = [];
          if (slice.cacheHitRate !== null && slice.cacheHitRate !== undefined) {
            line3Parts.push(L(`缓存命中 ${formatPercent(slice.cacheHitRate)}`, `Cache hit ${formatPercent(slice.cacheHitRate)}`));
          }
          if (slice.avgTps) {
            line3Parts.push(formatTps(slice.avgTps));
          }

          return `<div style="min-width:190px;max-width:260px;font-variant-numeric:tabular-nums">
            <div style="display:flex;justify-content:space-between;gap:12px;font-weight:600">
              <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(title)}</span>
              <span style="flex-shrink:0">${escapeHtml(valStr)}</span>
            </div>
            <div style="display:flex;justify-content:space-between;gap:12px;margin-top:2px;font-size:11px;color:${escapeHtml(palette.textMuted)}">
              <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(line2Left)}</span>
              <span style="flex-shrink:0">${formatSharePercent(share)}</span>
            </div>
            ${line3Parts.length ? `<div style="margin-top:3px;font-size:11px;color:${escapeHtml(palette.textMuted)}">${escapeHtml(line3Parts.join(' · '))}</div>` : ''}
          </div>`;
        }
      },
      series: [
        {
          type: 'pie',
          radius: ['66%', '88%'],
          center: ['50%', '50%'],
          startAngle: 90,
          padAngle: slices.length > 1 ? 1.5 : 0,
          selectedMode: false,
          selectedOffset: 6,
          avoidLabelOverlap: false,
          label: { show: false },
          labelLine: { show: false },
          emphasis: {
            scale: false,
            itemStyle: { opacity: 1 }
          },
          data: pieData
        }
      ]
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slices, effectiveMetric, activeKey, hoveredKey, palette, colorMap, reducedMotion, totalMetricVal, L]);

  useEChart({
    containerRef,
    option,
    notMerge: false,
    onClick: params => {
      const idx = typeof params.dataIndex === 'number' ? params.dataIndex : -1;
      const slice = idx >= 0 ? slices[idx] : undefined;
      if (slice) handleSliceActivate(slice);
    },
    onMouseOver: params => {
      const idx = typeof params.dataIndex === 'number' ? params.dataIndex : -1;
      const slice = idx >= 0 ? slices[idx] : undefined;
      if (slice) setHoveredKey(slice.key);
    },
    onMouseOut: () => {
      setHoveredKey(null);
    }
  });

  if (!slices.length) return null;

  return (
    <section aria-label={L('构成', 'Breakdown')} data-testid="usage-composition-section" className="min-w-0">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-[13px] font-semibold text-zinc-800">
          {L('构成', 'Composition')}
        </h3>
        <UsageSegmented
          size="xs"
          ariaLabel={L('构成维度', 'Composition dimension')}
          value={dimension}
          onChange={next => {
            setHoveredKey(null);
            setOtherExpanded(false);
            onChangeDimension(next);
          }}
          options={[
            { value: 'model', label: L('模型', 'Model') },
            { value: 'agent', label: 'Agent' },
            { value: 'project', label: L('项目', 'Project') }
          ]}
        />
      </div>

      <div className={`flex ${isPhone ? 'flex-col items-center gap-4' : 'items-center gap-4'}`}>
        {/* 环形图本体 + 内圈纯粹主/副汇总 + 环下方度量切换（零撞边） */}
        <div className="flex shrink-0 flex-col items-center">
          <div className={`relative ${isPhone ? 'h-[192px] w-[192px]' : 'h-[176px] w-[176px]'}`}>
            <div
              ref={containerRef}
              data-testid="usage-composition-donut"
              className="h-full w-full cursor-pointer"
              role="img"
              aria-label={L('用量构成环形图', 'Usage composition donut chart')}
            />
            <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center px-6 text-center">
              <div
                key={`${centerPrimary}-${centerSublabel}`}
                data-testid="usage-donut-center-value"
                className="text-[20px] font-semibold leading-tight tabular-nums text-zinc-900 transition-opacity duration-[var(--dur-fast)]"
              >
                {centerPrimary}
              </div>
              <div
                data-testid="usage-donut-center-sub"
                className="mt-1 max-w-[104px] truncate text-[11px] text-zinc-500"
                title={centerSublabel}
              >
                {centerSublabel}
              </div>
            </div>
          </div>
          <div
            data-testid="usage-donut-metric-switch"
            className="mt-2 flex items-center justify-center gap-1.5 text-[11px] leading-none"
          >
            {([
              ['tokens', 'Token'],
              ['turns', L('轮次', 'Turns')],
              ...(totalCost > 0 ? [['cost', L('费用', 'Cost')] as const] : [])
            ] as const).map(([mKey, mLabel], i) => (
              <span key={mKey} className="inline-flex items-center gap-1.5">
                {i > 0 && <span aria-hidden="true" className="text-zinc-300">/</span>}
                <button
                  type="button"
                  onClick={() => setMetric(mKey)}
                  className={`rounded px-1 py-0.5 transition-colors ${
                    effectiveMetric === mKey ? 'font-medium text-zinc-900' : 'text-zinc-400 hover:text-zinc-700'
                  }`}
                >
                  {mLabel}
                </button>
              </span>
            ))}
          </div>
        </div>

        {/* 右侧 / 手机下方交互式图例 */}
        <div className={`min-w-0 flex-1 ${isPhone ? 'w-full' : ''}`}>
          <div className={isPhone ? 'grid grid-cols-2 gap-1' : 'space-y-0.5'}>
            {slices.slice(0, 7).map(slice => {
              const label = localizeSliceLabel(slice, L);
              const val = metricValue(slice);
              const share = totalMetricVal > 0 ? val / totalMetricVal : slice.share;
              const isSelected = Boolean(activeKey && slice.key === activeKey && slice.kind !== 'other');
              const isDimmed = Boolean((hoveredKey || activeKey) && slice.key !== (hoveredKey ?? activeKey));
              const isUnrecorded = slice.kind === 'unrecorded';
              const isOther = slice.kind === 'other';

              return (
                <button
                  key={slice.key}
                  type="button"
                  data-donut-legend={slice.key}
                  aria-pressed={isOther ? otherExpanded : isSelected}
                  onMouseEnter={() => setHoveredKey(slice.key)}
                  onMouseLeave={() => setHoveredKey(null)}
                  onClick={() => handleSliceActivate(slice)}
                  className={`flex min-h-[36px] w-full items-center justify-between gap-2 rounded-md px-1.5 py-1 text-left text-[12px] transition-all duration-[var(--dur-fast)] sm:min-h-[28px] ${
                    isSelected ? 'bg-zinc-100 font-medium text-zinc-900' : 'text-zinc-700 hover:bg-zinc-50'
                  } ${isDimmed ? 'opacity-45' : 'opacity-100'}`}
                >
                  <span className="flex min-w-0 items-center gap-1.5" title={label}>
                    {isUnrecorded ? (
                      <span
                        aria-hidden="true"
                        className="h-2.5 w-2.5 shrink-0 rounded-full border border-dashed border-zinc-400"
                        style={{ background: UNRECORDED_STRIPE_BACKGROUND }}
                      />
                    ) : (
                      <span
                        aria-hidden="true"
                        className="h-2 w-2 shrink-0 rounded-full"
                        style={{ backgroundColor: colorMap.cssColor(slice.key, slice.kind) }}
                      />
                    )}
                    <span className={`truncate ${isUnrecorded ? 'font-normal text-zinc-600' : ''}`}>
                      {label}
                    </span>
                    {isOther && (
                      <span className="shrink-0 text-zinc-400">
                        {otherExpanded ? <ChevronDown size={12}/> : <ChevronRight size={12}/>}
                      </span>
                    )}
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5 text-[11px] tabular-nums text-zinc-500">
                    <span className="text-zinc-700">{formatMetricVal(val)}</span>
                    <span className="min-w-[34px] text-right">{formatSharePercent(share)}</span>
                  </span>
                </button>
              );
            })}
          </div>

          {/* 「其他」展开清单（不触发过滤） */}
          {otherSlice?.members && otherSlice.members.length > 0 && (
            <Disclosure open={otherExpanded}>
              <div
                data-testid="usage-donut-other-list"
                className="mt-1.5 max-h-[180px] space-y-0.5 overflow-y-auto border-l border-zinc-200 pl-3 text-[11.5px]"
              >
                {otherSlice.members.map(member => (
                  <div
                    key={member.key}
                    className="flex items-center justify-between gap-2 py-0.5 text-zinc-600"
                  >
                    <span className="truncate" title={member.label}>{member.label}</span>
                    <span className="shrink-0 tabular-nums text-zinc-500">
                      {formatUsageTokens(member.totalTokens)}
                    </span>
                  </div>
                ))}
              </div>
            </Disclosure>
          )}
        </div>
      </div>
    </section>
  );
}
