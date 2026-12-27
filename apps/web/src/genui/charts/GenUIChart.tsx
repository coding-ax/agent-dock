import { memo, useEffect, useMemo, useRef, useState } from 'react';
import * as echarts from 'echarts/core';
import { BarChart, LineChart, PieChart } from 'echarts/charts';
import { GridComponent, LegendComponent, TooltipComponent } from 'echarts/components';
import { SVGRenderer } from 'echarts/renderers';
import type { EChartsCoreOption } from 'echarts/core';
import type { GenUIChartSeries } from '@agent-dock/agent-dock-shared/genui';
import { useActiveTheme, useResolvedTheme } from '../../themes';
import { useActiveShellMode } from '../../mobile/shell-mode';
import { readThemePalette, type ResolvedChartPalette } from '../../charts/chart-theme';

echarts.use([
  BarChart,
  LineChart,
  PieChart,
  GridComponent,
  TooltipComponent,
  LegendComponent,
  SVGRenderer
]);

export interface GenUIChartProps {
  kind: 'bar' | 'line' | 'pie' | 'combo';
  title?: string;
  categories?: string[];
  series?: GenUIChartSeries[];
  labels?: string[];
  values?: number[];
  stacked?: boolean;
  horizontal?: boolean;
  area?: boolean;
  smooth?: boolean;
  donut?: boolean;
  unit?: string;
  themeMode?: 'light' | 'dark';
  staticExport?: boolean;
}

function buildChartOption(
  props: GenUIChartProps,
  palette: ResolvedChartPalette,
  compact: boolean
): EChartsCoreOption {
  const unitSuffix = props.unit ? ` ${props.unit}` : '';
  const animation = !props.staticExport;

  const baseTooltip = {
    backgroundColor: palette.tooltipBg,
    borderColor: palette.tooltipBorder,
    borderWidth: 1,
    textStyle: {
      color: palette.textPrimary,
      fontSize: 12,
      fontFamily: 'inherit'
    },
    confine: true
  };

  if (props.kind === 'pie') {
    const labels = props.labels ?? [];
    const values = props.values ?? [];
    const data = labels.map((name, idx) => ({
      name,
      value: values[idx] ?? 0
    }));
    const total = data.reduce((sum, item) => sum + (Number.isFinite(item.value) ? Math.max(0, item.value) : 0), 0);
    const pctByName = new Map<string, string>();
    for (const item of data) {
      const pct = total > 0 ? Math.round((Math.max(0, item.value) / total) * 100) : 0;
      pctByName.set(item.name, `${pct}%`);
    }
    return {
      animation,
      color: palette.colors,
      tooltip: {
        ...baseTooltip,
        trigger: 'item',
        formatter: `{b}: {c}${unitSuffix} ({d}%)`
      },
      legend: {
        bottom: 0,
        type: 'scroll',
        itemWidth: 10,
        itemHeight: 10,
        textStyle: { color: palette.textMuted, fontSize: compact ? 11 : 12 },
        ...(compact
          ? {
              formatter: (name: string) => {
                const pct = pctByName.get(name);
                return pct ? `${name} ${pct}` : name;
              }
            }
          : {})
      },
      series: [
        {
          type: 'pie',
          radius: props.donut ? (compact ? ['46%', '74%'] : ['46%', '72%']) : (compact ? '70%' : '70%'),
          center: ['50%', '43%'],
          avoidLabelOverlap: true,
          itemStyle: {
            borderRadius: 4,
            borderColor: palette.surfaceBg,
            borderWidth: 2
          },
          label: {
            show: !compact,
            color: palette.textPrimary,
            fontSize: 11.5,
            formatter: '{b} ({d}%)'
          },
          labelLine: {
            show: !compact,
            lineStyle: { color: palette.axisLine }
          },
          data
        }
      ]
    };
  }

  const categories = props.categories ?? [];
  const rawSeries = props.series ?? [];
  const showLegend = rawSeries.length > 1;
  const horizontal = props.kind === 'bar' && Boolean(props.horizontal);

  const categoryAxis = {
    type: 'category' as const,
    data: categories,
    axisLine: { lineStyle: { color: palette.axisLine } },
    axisTick: { show: false },
    axisLabel: {
      color: palette.textMuted,
      fontSize: compact ? 10.5 : 11.5,
      hideOverlap: true,
      interval: compact && categories.length > 5 ? 'auto' : 0
    }
  };

  const valueAxis = {
    type: 'value' as const,
    axisLine: { show: false },
    axisTick: { show: false },
    splitLine: { lineStyle: { color: palette.gridLine, type: 'dashed' as const } },
    axisLabel: {
      color: palette.textMuted,
      fontSize: compact ? 10.5 : 11.5,
      formatter: (val: number) => (props.unit ? `${val}${props.unit}` : String(val))
    }
  };

  const seriesConfig = rawSeries.map((s, idx) => {
    const resolvedType =
      props.kind === 'combo'
        ? (s.type ?? (idx === 0 ? 'bar' : 'line'))
        : props.kind === 'line'
          ? 'line'
          : 'bar';

    if (resolvedType === 'line') {
      return {
        name: s.name,
        type: 'line' as const,
        data: s.values,
        smooth: props.smooth !== false,
        symbol: 'circle',
        symbolSize: compact ? 5 : 6,
        lineStyle: { width: 2 },
        ...(props.area
          ? {
              areaStyle: {
                opacity: palette.dark ? 0.16 : 0.12
              }
            }
          : {})
      };
    }

    return {
      name: s.name,
      type: 'bar' as const,
      data: s.values,
      ...(props.stacked ? { stack: 'total' } : {}),
      barMaxWidth: compact ? 22 : 34,
      itemStyle: {
        borderRadius: props.stacked ? [0, 0, 0, 0] : horizontal ? [0, 4, 4, 0] : [4, 4, 0, 0]
      }
    };
  });

  return {
    animation,
    color: palette.colors,
    tooltip: {
      ...baseTooltip,
      trigger: 'axis',
      axisPointer: {
        type: props.kind === 'bar' ? 'shadow' : 'line',
        lineStyle: { color: palette.axisLine }
      }
    },
    legend: showLegend
      ? {
          top: 0,
          right: 0,
          type: 'scroll',
          itemWidth: 10,
          itemHeight: 10,
          textStyle: { color: palette.textMuted, fontSize: compact ? 11 : 12 }
        }
      : { show: false },
    grid: {
      top: showLegend ? 32 : 14,
      right: compact ? 12 : 16,
      bottom: 8,
      left: compact ? 8 : 12,
      containLabel: true
    },
    xAxis: horizontal ? valueAxis : categoryAxis,
    yAxis: horizontal ? categoryAxis : valueAxis,
    series: seriesConfig
  };
}

/**
 * Lazy-loaded modular ECharts renderer (`echarts/core` + Bar/Line/Pie + SVGRenderer).
 * Non-chart conversations download 0 KB of ECharts. Automatically follows all 20 AgentDock themes
 * and resizes responsively across 1280px desktop and 390px mobile viewports.
 */
const GenUIChart = memo(function GenUIChart(props: GenUIChartProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<echarts.ECharts | null>(null);
  const activeTheme = useActiveTheme();
  const resolvedMode = useResolvedTheme();
  const isPhone = useActiveShellMode() === 'phone';
  const [narrowContainer, setNarrowContainer] = useState(false);
  const dark = (props.themeMode ?? resolvedMode) === 'dark';

  const palette = useMemo(() => {
    void activeTheme.id;
    return readThemePalette(dark);
  }, [activeTheme.id, dark]);

  const compact = isPhone || narrowContainer;
  const option = useMemo(
    () => buildChartOption(props, palette, compact),
    [props, palette, compact]
  );

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    let chart = chartRef.current;
    if (!chart || chart.isDisposed()) {
      chart = echarts.init(el, undefined, { renderer: 'svg' });
      chartRef.current = chart;
    }
    chart.setOption(option, { notMerge: true, lazyUpdate: false });
  }, [option]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const syncNarrow = (width: number) => {
      if (width > 0) setNarrowContainer(width < 440);
    };
    syncNarrow(el.getBoundingClientRect().width);
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(entries => {
      const entry = entries[0];
      if (entry) syncNarrow(entry.contentRect.width);
      if (chartRef.current && !chartRef.current.isDisposed()) {
        chartRef.current.resize();
      }
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
    };
  }, []);

  useEffect(() => {
    return () => {
      if (chartRef.current && !chartRef.current.isDisposed()) {
        chartRef.current.dispose();
      }
      chartRef.current = null;
    };
  }, []);

  const heightClass = props.kind === 'pie'
    ? (isPhone ? 'h-[230px]' : 'h-[250px]')
    : (isPhone ? 'h-[220px]' : 'h-[260px]');

  return (
    <div
      className="ui-genui-chart-box"
      data-testid={`genui-chart-${props.kind}`}
      data-theme-mode={dark ? 'dark' : 'light'}
    >
      {props.title ? (
        <div className="ui-genui-chart-title">{props.title}</div>
      ) : null}
      <div
        ref={containerRef}
        className={`w-full min-w-0 ${heightClass}`}
        role="img"
        aria-label={props.title || `${props.kind} chart`}
      />
    </div>
  );
});

export default GenUIChart;
