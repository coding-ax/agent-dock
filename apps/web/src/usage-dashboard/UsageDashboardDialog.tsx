import { useEffect, useMemo, useRef, useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { BarChart3, RefreshCw, X } from 'lucide-react';
import { describeUsageModel } from '@agent-dock/agent-dock-shared';
import {
  api,
  type Agent,
  type UsageBreakdownGroup,
  type UsageDimension,
  type UsageGranularity,
  type UsageQueryParams
} from '../api';
import { prefersReducedMotion, readUsageChartPalette } from '../charts/chart-theme';
import { useBi } from '../i18n';
import { useIsTouchOrMobile } from '../mobile-ui';
import { useActiveTheme, useResolvedTheme } from '../themes';
import { UsageActivityHeatmap } from './UsageActivityHeatmap';
import { UsageBreakdownTable } from './UsageBreakdownTable';
import { UsageCompositionDonut } from './UsageCompositionDonut';
import { UsageEfficiencyBars } from './UsageEfficiencyBars';
import { UsageFilterBar, type ActiveCrossFilterChip } from './UsageFilterBar';
import { UsageKpiStrip } from './UsageKpiStrip';
import { UsageLatencyRanges, UsageMobileEfficiencyList } from './UsageLatencyRanges';
import { UsageTrendChart } from './UsageTrendChart';
import { buildUsageColorMap } from './usage-colors';
import {
  computePresetDates,
  localizeSliceLabel,
  type UsageDashboardFilter,
  type UsageRangePreset
} from './usage-format';

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() => prefersReducedMotion());
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onChange = () => setReduced(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  return reduced;
}

function useIsPhoneViewport(): boolean {
  const [isPhone, setIsPhone] = useState(() => (typeof window !== 'undefined' ? window.innerWidth < 640 : false));
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onResize = () => setIsPhone(window.innerWidth < 640);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  return isPhone;
}

function DashboardSkeleton() {
  return (
    <div data-testid="usage-dashboard-skeleton" className="space-y-7 py-4">
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-5">
        {Array.from({ length: 5 }, (_, idx) => (
          <div key={idx} className="space-y-2">
            <div className="ui-skeleton h-3 w-16 rounded bg-zinc-100"/>
            <div className="ui-skeleton h-7 w-24 rounded bg-zinc-100"/>
          </div>
        ))}
      </div>
      <div className="grid grid-cols-1 gap-7 lg:grid-cols-3">
        <div className="lg:col-span-2">
          <div className="mb-3 ui-skeleton h-4 w-24 rounded bg-zinc-100"/>
          <div className="flex h-[220px] items-end gap-3 pt-6">
            {[45, 72, 58, 88, 64, 94, 52].map((h, i) => (
              <div key={i} className="ui-skeleton flex-1 rounded-t bg-zinc-100" style={{ height: `${h}%` }}/>
            ))}
          </div>
        </div>
        <div className="flex flex-col items-center justify-center gap-3">
          <div className="ui-skeleton h-44 w-44 rounded-full bg-zinc-100"/>
          <div className="ui-skeleton h-3 w-32 rounded bg-zinc-100"/>
        </div>
      </div>
    </div>
  );
}

export function UsageDashboardDialog({
  agents,
  onClose,
  onOpenSession
}: {
  agents: Agent[];
  onClose(): void;
  onOpenSession(sessionId: string): void;
}) {
  const L = useBi();
  const isTouchOrMobile = useIsTouchOrMobile();
  const isPhone = useIsPhoneViewport();
  const reducedMotion = usePrefersReducedMotion();
  const activeTheme = useActiveTheme();
  const resolvedMode = useResolvedTheme();
  const dark = resolvedMode === 'dark';

  const initial7d = useMemo(() => computePresetDates('7d'), []);
  const [filter, setFilter] = useState<UsageDashboardFilter>(() => ({
    preset: '7d',
    from: initial7d.from,
    to: initial7d.to,
    granularity: 'auto'
  }));
  const [compositionDim, setCompositionDim] = useState<UsageDimension>('model');
  const [groupBy, setGroupBy] = useState<UsageBreakdownGroup>('project');

  // 稳定配色排名缓存（按当前时间范围缓存未加交叉过滤时的构成顺序）
  const colorRankRef = useRef<{
    rangeKey: string;
    model: Array<{ key: string; kind: 'item' | 'other' | 'unrecorded' }>;
    agent: Array<{ key: string; kind: 'item' | 'other' | 'unrecorded' }>;
    project: Array<{ key: string; kind: 'item' | 'other' | 'unrecorded' }>;
  }>({ rangeKey: '', model: [], agent: [], project: [] });

  const queryParams = useMemo<UsageQueryParams>(() => ({
    ...(filter.from ? { from: filter.from } : {}),
    ...(filter.to ? { to: filter.to } : {}),
    ...(filter.agentId ? { agentId: filter.agentId } : {}),
    ...(filter.modelKey ? { modelKey: filter.modelKey } : {}),
    ...(filter.project ? { project: filter.project } : {})
  }), [filter.from, filter.to, filter.agentId, filter.modelKey, filter.project]);

  const insightsParams = useMemo<UsageQueryParams>(() => ({
    ...queryParams,
    granularity: filter.granularity,
    top: 5
  }), [queryParams, filter.granularity]);

  const insightsQuery = useQuery({
    queryKey: ['usage-insights', insightsParams],
    queryFn: () => api.usageInsights(insightsParams),
    placeholderData: keepPreviousData,
    staleTime: 15_000
  });

  const breakdownQuery = useQuery({
    queryKey: ['usage-breakdown', groupBy, queryParams],
    queryFn: () => api.usageBreakdown(groupBy, { ...queryParams, limit: 100 }),
    placeholderData: keepPreviousData,
    staleTime: 15_000
  });

  const insights = insightsQuery.data;
  const breakdownItems = breakdownQuery.data?.items ?? [];

  const rangeKey = `${filter.from ?? ''}|${filter.to ?? ''}`;
  if (insights) {
    const isRangeChanged = colorRankRef.current.rangeKey !== rangeKey;
    const isUnfiltered = !filter.agentId && !filter.modelKey && !filter.project;
    if (isRangeChanged || isUnfiltered || !colorRankRef.current.model.length) {
      colorRankRef.current = {
        rangeKey,
        model: insights.composition.model.map(s => ({ key: s.key, kind: s.kind })),
        agent: insights.composition.agent.map(s => ({ key: s.key, kind: s.kind })),
        project: insights.composition.project.map(s => ({ key: s.key, kind: s.kind }))
      };
    }
  }

  const palette = useMemo(() => {
    void activeTheme.id;
    return readUsageChartPalette(dark);
  }, [activeTheme.id, dark]);

  const colorMaps = useMemo<Record<UsageDimension, ReturnType<typeof buildUsageColorMap>>>(() => ({
    model: buildUsageColorMap(
      colorRankRef.current.model.length ? colorRankRef.current.model : (insights?.composition.model ?? []),
      palette
    ),
    agent: buildUsageColorMap(
      colorRankRef.current.agent.length ? colorRankRef.current.agent : (insights?.composition.agent ?? []),
      palette
    ),
    project: buildUsageColorMap(
      colorRankRef.current.project.length ? colorRankRef.current.project : (insights?.composition.project ?? []),
      palette
    )
  }), [insights, palette]);

  const applyPreset = (next: Exclude<UsageRangePreset, 'custom'>) => {
    const bounds = computePresetDates(next);
    setFilter(prev => ({
      ...prev,
      preset: next,
      from: bounds.from,
      to: bounds.to,
      granularity: 'auto'
    }));
  };

  const handleDateRangeChange = (from: string, to: string) => {
    setFilter(prev => ({
      ...prev,
      preset: 'custom',
      from,
      to,
      granularity: 'auto'
    }));
  };

  const handleAgentChange = (agentId: string) => {
    setFilter(prev => ({
      ...prev,
      agentId: agentId || undefined
    }));
  };

  const handleToggleFilter = (dim: UsageDimension, key: string) => {
    setFilter(prev => {
      if (dim === 'model') {
        return { ...prev, modelKey: prev.modelKey === key ? undefined : key };
      }
      if (dim === 'agent') {
        return { ...prev, agentId: prev.agentId === key ? undefined : key };
      }
      return { ...prev, project: prev.project === key ? undefined : key };
    });
  };

  const handleDrilldown = (drill: { from: string; to: string; nextGranularity: UsageGranularity }) => {
    setFilter(prev => ({
      ...prev,
      preset: 'custom',
      from: drill.from,
      to: drill.to,
      granularity: drill.nextGranularity
    }));
  };

  const clearCrossFilters = () => {
    setFilter(prev => ({
      ...prev,
      modelKey: undefined,
      project: undefined
    }));
  };

  const clearAllFilters = () => {
    setFilter(prev => ({
      ...prev,
      agentId: undefined,
      modelKey: undefined,
      project: undefined
    }));
  };

  const crossFilterChips = useMemo<ActiveCrossFilterChip[]>(() => {
    const list: ActiveCrossFilterChip[] = [];
    if (filter.modelKey) {
      const matched = insights?.composition.model.find(s => s.key === filter.modelKey);
      const modelLabel = matched
        ? localizeSliceLabel(matched, L)
        : localizeSliceLabel(
            {
              kind: filter.modelKey === '__unrecorded__' ? 'unrecorded' : 'item',
              label: describeUsageModel(filter.modelKey).label
            },
            L
          );
      list.push({
        kind: 'model',
        label: `${L('模型', 'Model')}: ${modelLabel}`,
        onRemove: () => setFilter(prev => ({ ...prev, modelKey: undefined }))
      });
    }
    if (filter.project) {
      const matched = insights?.composition.project.find(s => s.key === filter.project);
      const projectLabel = matched?.label || filter.project.split('/').filter(Boolean).pop() || filter.project;
      list.push({
        kind: 'project',
        label: `${L('项目', 'Project')}: ${projectLabel}`,
        onRemove: () => setFilter(prev => ({ ...prev, project: undefined }))
      });
    }
    return list;
  }, [filter.modelKey, filter.project, insights?.composition, L]);

  const hasAnyCrossFilter = Boolean(filter.agentId || filter.modelKey || filter.project);
  const refreshing = insightsQuery.isFetching || breakdownQuery.isFetching;
  const isTransitioning = Boolean(insights) && (insightsQuery.isPlaceholderData || insightsQuery.isFetching);
  const isInitialLoading = insightsQuery.isLoading && !insights;
  const hasError = insightsQuery.isError && !insights;
  const hasData = Boolean(insights && insights.kpis.current.turnCount > 0);

  const refreshAll = () => {
    void insightsQuery.refetch();
    void breakdownQuery.refetch();
  };

  const activeFilterKeys: Record<UsageDimension, string | undefined> = {
    model: filter.modelKey,
    agent: filter.agentId,
    project: filter.project
  };

  return (
    <div
      className="ui-overlay ui-overlay-sheet fixed inset-0 z-[60] flex items-center justify-center bg-scrim/35 p-0 sm:p-5"
      onClick={event => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={L('消耗看板', 'Usage Dashboard')}
        className="ui-dialog flex h-[100dvh] max-h-[100dvh] w-full max-w-[1200px] flex-col overflow-hidden rounded-none border-0 bg-elevated text-zinc-900 shadow-3 sm:h-[min(92dvh,980px)] sm:rounded-2xl sm:border sm:border-zinc-200"
      >
        {/* Header：仅留标题 + 刷新/关闭，零冗余副标题 */}
        <header className="flex shrink-0 items-center justify-between gap-3 border-b border-zinc-200 px-3.5 py-3 sm:px-5 sm:py-3.5">
          <div className="flex min-w-0 items-center gap-2">
            <BarChart3 size={17} className="shrink-0 text-zinc-700"/>
            <h2 className="truncate text-[15px] font-semibold text-zinc-900">
              {L('消耗看板', 'Usage Dashboard')}
            </h2>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={refreshAll}
              disabled={refreshing}
              aria-label={L('刷新消耗看板', 'Refresh usage dashboard')}
              className="grid h-9 w-9 place-items-center rounded-lg text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-50 sm:h-8 sm:w-8"
            >
              <RefreshCw size={14} className={refreshing ? 'animate-spin' : ''}/>
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label={L('关闭', 'Close')}
              className="grid h-9 w-9 place-items-center rounded-lg text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900 sm:h-8 sm:w-8"
            >
              <X size={16}/>
            </button>
          </div>
        </header>

        {/* 主滚动容器（内部含 sticky 筛选条，单层容器无套娃） */}
        <div className="flex-1 overflow-y-auto pb-[max(1.25rem,env(safe-area-inset-bottom))]">
          <UsageFilterBar
            filter={filter}
            agents={agents}
            isTouchOrMobile={isTouchOrMobile}
            chips={crossFilterChips}
            onSelectPreset={applyPreset}
            onChangeDateRange={handleDateRangeChange}
            onChangeAgent={handleAgentChange}
            onClearAllChips={clearCrossFilters}
            L={L}
          />

          <div
            className={`px-3.5 sm:px-5 transition-opacity duration-[var(--dur-fast)] ${
              isTransitioning ? 'opacity-55' : 'opacity-100'
            }`}
          >
            {isInitialLoading ? (
              <DashboardSkeleton/>
            ) : hasError ? (
              <div data-testid="usage-error-state" className="flex flex-col items-center justify-center gap-2 py-20 text-center">
                <p className="text-[13px] text-zinc-600">{L('加载失败', 'Failed to load usage data')}</p>
                <button
                  type="button"
                  onClick={refreshAll}
                  className="rounded-lg bg-zinc-100 px-3 py-1.5 text-[12px] font-medium text-zinc-800 transition-colors hover:bg-zinc-200"
                >
                  {L('重试', 'Retry')}
                </button>
              </div>
            ) : !hasData ? (
              <div data-testid="usage-empty-state" className="flex flex-col items-center justify-center gap-2.5 py-20 text-center">
                <p className="text-[13px] text-zinc-500">
                  {hasAnyCrossFilter
                    ? L('没有符合条件的用量', 'No usage matches the current filters')
                    : L('这段时间没有用量', 'No usage in this period')}
                </p>
                {hasAnyCrossFilter ? (
                  <button
                    type="button"
                    onClick={clearAllFilters}
                    className="rounded-lg bg-zinc-100 px-3 py-1.5 text-[12px] font-medium text-zinc-800 transition-colors hover:bg-zinc-200"
                  >
                    {L('清除筛选', 'Clear filters')}
                  </button>
                ) : filter.preset !== 'all' ? (
                  <button
                    type="button"
                    onClick={() => applyPreset('all')}
                    className="rounded-lg bg-zinc-100 px-3 py-1.5 text-[12px] font-medium text-zinc-800 transition-colors hover:bg-zinc-200"
                  >
                    {L('看全部时间', 'View all time')}
                  </button>
                ) : null}
              </div>
            ) : insights ? (
              <div className="space-y-7 pb-4">
                {/* 1. 5 项无卡片 KPI 指标带 */}
                <UsageKpiStrip insights={insights} L={L}/>

                {/* 2. 主分析区：趋势堆叠柱 + 构成环形图 */}
                <div className="grid grid-cols-1 gap-7 lg:grid-cols-[minmax(0,1.42fr)_minmax(390px,1fr)] lg:items-start">
                  <div className="min-w-0">
                    <UsageTrendChart
                      insights={insights}
                      from={filter.from}
                      to={filter.to}
                      granularityParam={filter.granularity}
                      onChangeGranularity={g => setFilter(prev => ({ ...prev, granularity: g }))}
                      onDrilldown={handleDrilldown}
                      palette={palette}
                      modelColorMap={colorMaps.model}
                      agentColorMap={colorMaps.agent}
                      reducedMotion={reducedMotion}
                      isPhone={isPhone}
                      L={L}
                    />
                  </div>
                  <div className="min-w-0 lg:border-l lg:border-zinc-200 lg:pl-6">
                    <UsageCompositionDonut
                      composition={insights.composition}
                      dimension={compositionDim}
                      onChangeDimension={setCompositionDim}
                      activeFilterKeys={activeFilterKeys}
                      onToggleFilter={handleToggleFilter}
                      palette={palette}
                      colorMaps={colorMaps}
                      reducedMotion={reducedMotion}
                      isPhone={isPhone}
                      isTouchOrMobile={isTouchOrMobile}
                      L={L}
                    />
                  </div>
                </div>

                {/* 3. 效率与速度区：桌面左右并排 1/2 + 1/2，手机合并为单列表 */}
                {insights.efficiency.length > 0 && (
                  <div className="border-t border-zinc-200 pt-6">
                    {isPhone ? (
                      <UsageMobileEfficiencyList
                        rows={insights.efficiency}
                        colorMap={colorMaps.model}
                        L={L}
                      />
                    ) : (
                      <div className="grid grid-cols-1 gap-7 lg:grid-cols-2 lg:items-start">
                        <UsageEfficiencyBars
                          rows={insights.efficiency}
                          colorMap={colorMaps.model}
                          L={L}
                        />
                        <div className="min-w-0 lg:border-l lg:border-zinc-200 lg:pl-6">
                          <UsageLatencyRanges
                            rows={insights.efficiency}
                            colorMap={colorMaps.model}
                            L={L}
                          />
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* 4. 活跃时段热力图（仅范围 >= 3 天显示；否则整块不渲染） */}
                <UsageActivityHeatmap
                  activity={insights.activity}
                  isPhone={isPhone}
                  L={L}
                />

                {/* 5. 精修可排序明细表 */}
                <UsageBreakdownTable
                  groupBy={groupBy}
                  onChangeGroupBy={setGroupBy}
                  items={breakdownItems}
                  totalWindowTokens={insights.kpis.current.totalTokens}
                  activeFilterKeys={activeFilterKeys}
                  onToggleFilter={handleToggleFilter}
                  onOpenSession={sessionId => {
                    onClose();
                    onOpenSession(sessionId);
                  }}
                  colorMaps={colorMaps}
                  isPhone={isPhone}
                  isLoading={breakdownQuery.isLoading}
                  L={L}
                />
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}
