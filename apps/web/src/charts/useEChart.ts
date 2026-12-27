import { useEffect, useRef, type RefObject } from 'react';
import * as echarts from 'echarts/core';
import { BarChart, LineChart, PieChart } from 'echarts/charts';
import { GridComponent, LegendComponent, TooltipComponent } from 'echarts/components';
import { SVGRenderer } from 'echarts/renderers';
import type { EChartsCoreOption } from 'echarts/core';

echarts.use([
  BarChart,
  LineChart,
  PieChart,
  GridComponent,
  TooltipComponent,
  LegendComponent,
  SVGRenderer
]);

export interface UseEChartOptions {
  containerRef: RefObject<HTMLDivElement | null>;
  option: EChartsCoreOption | null;
  onClick?: (params: Record<string, unknown>) => void;
  onGridClick?: (xIndex: number) => void;
  onMouseOver?: (params: Record<string, unknown>) => void;
  onMouseOut?: (params: Record<string, unknown>) => void;
  notMerge?: boolean;
}

/**
 * 复用 ECharts 6.1 SVG 渲染器与 ResizeObserver 生命周期封装。
 * 随所在懒加载组件按需下载（主 bundle 0 KB），卸载时可靠释放实例避免残留报错。
 */
export function useEChart({
  containerRef,
  option,
  onClick,
  onGridClick,
  onMouseOver,
  onMouseOut,
  notMerge = false
}: UseEChartOptions): void {
  const chartRef = useRef<echarts.ECharts | null>(null);
  const handlersRef = useRef({ onClick, onGridClick, onMouseOver, onMouseOut });
  handlersRef.current = { onClick, onGridClick, onMouseOver, onMouseOut };

  useEffect(() => {
    const el = containerRef.current;
    if (!el || !option) return;

    let chart = chartRef.current;
    if (!chart || chart.isDisposed()) {
      chart = echarts.init(el, undefined, { renderer: 'svg' });
      chartRef.current = chart;

      chart.on('click', (params: unknown) => {
        if (params && typeof params === 'object') {
          handlersRef.current.onClick?.(params as Record<string, unknown>);
        }
      });
      chart.getZr().on('click', (event: { offsetX?: number; offsetY?: number }) => {
        if (!handlersRef.current.onGridClick) return;
        const activeChart = chartRef.current;
        if (!activeChart || activeChart.isDisposed()) return;
        const pt: [number, number] = [event.offsetX ?? -1, event.offsetY ?? -1];
        if (!activeChart.containPixel('grid', pt)) return;
        const coord = activeChart.convertFromPixel({ seriesIndex: 0 }, pt);
        if (Array.isArray(coord) && typeof coord[0] === 'number' && Number.isFinite(coord[0])) {
          handlersRef.current.onGridClick(Math.round(coord[0]));
        }
      });
      chart.on('mouseover', (params: unknown) => {
        if (params && typeof params === 'object') {
          handlersRef.current.onMouseOver?.(params as Record<string, unknown>);
        }
      });
      chart.on('mouseout', (params: unknown) => {
        if (params && typeof params === 'object') {
          handlersRef.current.onMouseOut?.(params as Record<string, unknown>);
        }
      });
    }

    chart.setOption(option, { notMerge, lazyUpdate: false });
  }, [containerRef, option, notMerge]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      const chart = chartRef.current;
      if (chart && !chart.isDisposed()) {
        chart.resize();
      }
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
    };
  }, [containerRef]);

  useEffect(() => {
    return () => {
      const chart = chartRef.current;
      if (chart && !chart.isDisposed()) {
        chart.dispose();
      }
      chartRef.current = null;
    };
  }, []);
}
