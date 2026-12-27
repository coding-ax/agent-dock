import { Fragment, useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight } from 'lucide-react';
import { computeCacheHitStats, describeUsageModel } from '@agent-dock/agent-dock-shared';
import type { UsageBreakdownGroup, UsageBreakdownItem, UsageDimension } from '../api';
import { Disclosure } from '../Disclosure';
import { HoverTooltip } from '../HoverTooltip';
import { UsageSegmented } from './UsageSegmented';
import {
  formatCost,
  formatDuration,
  formatPercent,
  formatSharePercent,
  formatTps,
  formatUsageTokens,
  localizeVariant,
  type BiTranslator
} from './usage-format';
import { UNRECORDED_STRIPE_BACKGROUND, type UsageColorAssignment } from './usage-colors';

type SortColumn = 'totalTokens' | 'share' | 'cacheHitRate' | 'avgTps' | 'ttftP50Ms' | 'turnCount' | 'costUsd';
type SortDirection = 'desc' | 'asc';

const INITIAL_ROW_LIMIT = 20;

export function UsageBreakdownTable({
  groupBy,
  onChangeGroupBy,
  items,
  totalWindowTokens,
  activeFilterKeys,
  onToggleFilter,
  onOpenSession,
  colorMaps,
  isPhone,
  isLoading,
  L
}: {
  groupBy: UsageBreakdownGroup;
  onChangeGroupBy(next: UsageBreakdownGroup): void;
  items: readonly UsageBreakdownItem[];
  totalWindowTokens: number;
  activeFilterKeys: Record<UsageDimension, string | undefined>;
  onToggleFilter(dim: UsageDimension, key: string): void;
  onOpenSession(sessionId: string): void;
  colorMaps: Record<UsageDimension, UsageColorAssignment>;
  isPhone: boolean;
  isLoading: boolean;
  L: BiTranslator;
}) {
  const [sortCol, setSortCol] = useState<SortColumn>('totalTokens');
  const [sortDir, setSortDir] = useState<SortDirection>('desc');
  const [expandedKeys, setExpandedKeys] = useState<Record<string, boolean>>({});
  const [showAll, setShowAll] = useState(false);

  const toggleSort = (col: SortColumn) => {
    if (sortCol === col) {
      setSortDir(prev => (prev === 'desc' ? 'asc' : 'desc'));
    } else {
      setSortCol(col);
      setSortDir('desc');
    }
  };

  const toggleExpand = (key: string) => {
    setExpandedKeys(prev => ({ ...prev, [key]: !prev[key] }));
  };

  const denominator = useMemo(() => {
    if (totalWindowTokens > 0) return totalWindowTokens;
    return Math.max(1, items.reduce((sum, item) => sum + item.totals.totalTokens, 0));
  }, [totalWindowTokens, items]);

  const maxTokens = useMemo(
    () => Math.max(1, ...items.map(i => i.totals.totalTokens)),
    [items]
  );

  const hasAnyCache = useMemo(
    () => items.some(i => (i.totals.cacheHitRate ?? computeCacheHitStats(i.totals).rate) !== null),
    [items]
  );
  const hasAnyTtft = useMemo(
    () => items.some(i => i.totals.ttftP50Ms !== null && i.totals.ttftP50Ms !== undefined),
    [items]
  );
  const hasAnyCost = useMemo(
    () => items.some(i => i.totals.costUsd > 0),
    [items]
  );

  const sortedItems = useMemo(() => {
    const arr = [...items];
    const readVal = (item: UsageBreakdownItem): number => {
      switch (sortCol) {
        case 'totalTokens':
        case 'share':
          return item.totals.totalTokens;
        case 'cacheHitRate': {
          const r = item.totals.cacheHitRate ?? computeCacheHitStats(item.totals).rate;
          return r ?? -1;
        }
        case 'avgTps':
          return item.totals.avgTps ?? -1;
        case 'ttftP50Ms':
          return item.totals.ttftP50Ms ?? (sortDir === 'asc' ? Number.MAX_SAFE_INTEGER : -1);
        case 'turnCount':
          return item.totals.turnCount;
        case 'costUsd':
          return item.totals.costUsd;
      }
    };
    arr.sort((a, b) => {
      const diff = readVal(b) - readVal(a);
      return sortDir === 'desc' ? diff : -diff;
    });
    return arr;
  }, [items, sortCol, sortDir]);

  const visibleItems = showAll ? sortedItems : sortedItems.slice(0, INITIAL_ROW_LIMIT);

  const displayLabel = (item: UsageBreakdownItem) =>
    item.unrecorded ? L('未记录模型', 'Model not recorded') : item.label;

  const displaySublabel = (item: UsageBreakdownItem): string | undefined => {
    if (groupBy === 'model') {
      if (item.unrecorded) {
        const names = item.agents?.map(a => a.label).join(L('、', ', '));
        return names || item.sublabel;
      }
      const routeCount = item.children?.length ?? 0;
      if (routeCount > 1 && item.children?.[0]) {
        const first = item.children[0];
        const firstPart = first.route ? `${first.route} · ${first.agentLabel}` : first.agentLabel;
        return L(`${firstPart} 等 ${routeCount} 个渠道`, `${firstPart} +${routeCount - 1} routes`);
      }
      if (item.rawModels?.length === 1 && item.rawModels[0] !== item.label) {
        return item.sublabel ? `${item.sublabel} · ${item.rawModels[0]}` : item.rawModels[0];
      }
      return item.sublabel;
    }
    if (groupBy === 'session') {
      const parts = [item.sublabel].filter(Boolean);
      if (item.model) {
        const info = describeUsageModel(item.model);
        if (!info.unrecorded) parts.push(info.label);
      }
      return parts.join(' · ') || undefined;
    }
    return item.sublabel && item.sublabel !== item.label ? item.sublabel : undefined;
  };

  const itemColorCss = (item: UsageBreakdownItem): string => {
    if (groupBy === 'model') return colorMaps.model.cssColor(item.modelKey ?? item.key, item.unrecorded ? 'unrecorded' : 'item');
    if (groupBy === 'agent') return colorMaps.agent.cssColor(item.agentId ?? item.key, 'item');
    if (groupBy === 'project') return colorMaps.project.cssColor(item.cwd ?? item.key, 'item');
    if (item.modelKey) return colorMaps.model.cssColor(item.modelKey, 'item');
    return colorMaps.agent.cssColor(item.agentId ?? item.key, 'item');
  };

  const isRowSelected = (item: UsageBreakdownItem): boolean => {
    if (groupBy === 'model') return Boolean(activeFilterKeys.model && activeFilterKeys.model === (item.modelKey ?? item.key));
    if (groupBy === 'agent') return Boolean(activeFilterKeys.agent && activeFilterKeys.agent === (item.agentId ?? item.key));
    if (groupBy === 'project') return Boolean(activeFilterKeys.project && activeFilterKeys.project === (item.cwd ?? item.key));
    return false;
  };

  const handleRowClick = (item: UsageBreakdownItem) => {
    if (groupBy === 'session') {
      if (item.sessionId) onOpenSession(item.sessionId);
      return;
    }
    const targetKey = groupBy === 'model'
      ? (item.modelKey ?? item.key)
      : groupBy === 'agent'
        ? (item.agentId ?? item.key)
        : (item.cwd ?? item.key);
    onToggleFilter(groupBy, targetKey);
  };

  const renderSortHeader = (col: SortColumn, label: string, alignRight = true) => {
    const active = sortCol === col;
    return (
      <th
        aria-sort={active ? (sortDir === 'desc' ? 'descending' : 'ascending') : 'none'}
        className={`whitespace-nowrap px-3 py-2.5 font-medium ${alignRight ? 'text-right' : 'text-left'}`}
      >
        <button
          type="button"
          onClick={() => toggleSort(col)}
          className={`inline-flex items-center gap-1 rounded px-0.5 transition-colors hover:text-zinc-900 ${
            active ? 'text-zinc-900' : 'text-zinc-500'
          }`}
        >
          <span>{label}</span>
          {active && (sortDir === 'desc' ? <ArrowDown size={11}/> : <ArrowUp size={11}/>)}
        </button>
      </th>
    );
  };

  const renderTokenBreakdownTooltip = (item: UsageBreakdownItem) => {
    const t = item.totals;
    return (
      <div className="min-w-[180px] space-y-1 text-[11.5px] tabular-nums">
        <div className="font-semibold text-zinc-900">{displayLabel(item)}</div>
        <div className="space-y-0.5 text-zinc-600">
          <div className="flex justify-between gap-3">
            <span>{L('输入', 'Input')}</span>
            <span>{formatUsageTokens(t.inputTokens)}</span>
          </div>
          <div className="flex justify-between gap-3">
            <span>{L('缓存读', 'Cache Read')}</span>
            <span>{formatUsageTokens(t.cacheReadTokens)}</span>
          </div>
          {t.cacheWriteTokens > 0 && (
            <div className="flex justify-between gap-3">
              <span>{L('缓存写', 'Cache Write')}</span>
              <span>{formatUsageTokens(t.cacheWriteTokens)}</span>
            </div>
          )}
          <div className="flex justify-between gap-3">
            <span>{L('输出', 'Output')}</span>
            <span>{formatUsageTokens(t.outputTokens)}</span>
          </div>
          {t.thoughtTokens > 0 && (
            <div className="flex justify-between gap-3">
              <span>{L('思考', 'Thinking')}</span>
              <span>{formatUsageTokens(t.thoughtTokens)}</span>
            </div>
          )}
        </div>
        {item.unrecorded && (
          <div className="border-t border-zinc-200/80 pt-1 text-[11px] text-zinc-500">
            {L('这部分记录生成时没有保存模型名', 'Model name was not saved for these turns')}
          </div>
        )}
      </div>
    );
  };

  return (
    <section
      aria-label={L('明细', 'Details')}
      data-testid="usage-breakdown-section"
      className="border-t border-zinc-200 pt-6"
    >
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-3">
          <h3 className="text-[13px] font-semibold text-zinc-800">
            {L('明细', 'Details')}
          </h3>
          <UsageSegmented
            role="tablist"
            size="xs"
            ariaLabel={L('明细维度', 'Detail tabs')}
            value={groupBy}
            onChange={next => {
              setExpandedKeys({});
              setShowAll(false);
              onChangeGroupBy(next);
            }}
            options={[
              { value: 'project', label: L('项目', 'Project') },
              { value: 'agent', label: 'Agent' },
              { value: 'session', label: L('会话', 'Session') },
              { value: 'model', label: L('模型', 'Model') }
            ]}
          />
        </div>
        <span className="text-[11px] tabular-nums text-zinc-500">
          {L(`共 ${items.length} 项`, `${items.length} items`)}
        </span>
      </div>

      {isLoading && !items.length ? (
        <div className="space-y-2 py-2">
          {Array.from({ length: 5 }, (_, idx) => (
            <div key={idx} className="ui-skeleton h-9 rounded-md bg-zinc-100"/>
          ))}
        </div>
      ) : !items.length ? (
        <div className="py-8 text-center text-[12.5px] text-zinc-500">
          {L('当前筛选暂无明细', 'No matching items')}
        </div>
      ) : isPhone ? (
        /* 手机端（< 640px）：无横向滚动的可展开行列表 */
        <div data-testid="usage-mobile-breakdown-list" className="divide-y divide-zinc-200">
          {visibleItems.map(item => {
            const label = displayLabel(item);
            const sub = displaySublabel(item);
            const expanded = Boolean(expandedKeys[item.key]);
            const selected = isRowSelected(item);
            const ratio = Math.max(3, Math.round((item.totals.totalTokens / maxTokens) * 100));
            const share = item.totals.totalTokens / denominator;
            const cacheRate = item.totals.cacheHitRate ?? computeCacheHitStats(item.totals).rate;

            return (
              <div
                key={item.key}
                className={`py-2.5 ${selected ? 'border-l-2 border-accent pl-2.5' : ''}`}
              >
                <button
                  type="button"
                  onClick={() => toggleExpand(item.key)}
                  className="flex min-h-[38px] w-full items-center justify-between gap-2 text-left"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      {item.unrecorded ? (
                        <span
                          aria-hidden="true"
                          className="h-2 w-2 shrink-0 rounded-full border border-dashed border-zinc-400"
                          style={{ background: UNRECORDED_STRIPE_BACKGROUND }}
                        />
                      ) : (
                        <span
                          aria-hidden="true"
                          className="h-2 w-2 shrink-0 rounded-full"
                          style={{ backgroundColor: itemColorCss(item) }}
                        />
                      )}
                      <span className={`truncate text-[13px] ${item.unrecorded ? 'font-normal text-zinc-600' : 'font-medium text-zinc-900'}`}>
                        {label}
                      </span>
                    </div>
                    {sub && <div className="mt-0.5 truncate text-[11px] text-zinc-400">{sub}</div>}
                    <div className="mt-1.5 h-[3px] w-full overflow-hidden rounded-full bg-zinc-100">
                      <div
                        className="h-full rounded-full"
                        style={{
                          width: `${ratio}%`,
                          ...(item.unrecorded ? { background: UNRECORDED_STRIPE_BACKGROUND } : { backgroundColor: itemColorCss(item) })
                        }}
                      />
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5 pl-2">
                    <div className="text-right tabular-nums">
                      <div className="text-[12.5px] font-semibold text-zinc-900">{formatUsageTokens(item.totals.totalTokens)}</div>
                      <div className="text-[10.5px] text-zinc-500">{formatSharePercent(share)}</div>
                    </div>
                    <span className="text-zinc-400">
                      {expanded ? <ChevronDown size={14}/> : <ChevronRight size={14}/>}
                    </span>
                  </div>
                </button>

                <Disclosure open={expanded}>
                  <div className="mt-2 space-y-2 border-t border-zinc-100 pt-2 text-[11.5px] tabular-nums text-zinc-600">
                    <div className="grid grid-cols-2 gap-x-4 gap-y-1">
                      <div className="flex justify-between"><span>{L('缓存命中', 'Cache Hit')}</span><span>{formatPercent(cacheRate)}</span></div>
                      <div className="flex justify-between"><span>{L('输出速度', 'Speed')}</span><span>{formatTps(item.totals.avgTps)}</span></div>
                      <div className="flex justify-between"><span>{L('首字 P50', 'First P50')}</span><span>{formatDuration(item.totals.ttftP50Ms)}</span></div>
                      <div className="flex justify-between"><span>{L('轮次', 'Turns')}</span><span>{item.totals.turnCount}</span></div>
                      {item.totals.costUsd > 0 && (
                        <div className="flex justify-between"><span>{L('费用', 'Cost')}</span><span>{formatCost(item.totals.costUsd)}</span></div>
                      )}
                    </div>
                    {groupBy === 'model' && item.children && item.children.length > 1 && (
                      <div className="space-y-1 border-t border-zinc-100 pt-1.5">
                        {item.children.map(child => (
                          <div key={child.key} className="flex items-center justify-between gap-2 text-[11px] text-zinc-500">
                            <span className="truncate">{child.label}</span>
                            <span>{formatUsageTokens(child.totals.totalTokens)}</span>
                          </div>
                        ))}
                      </div>
                    )}
                    <div className="flex justify-end pt-0.5">
                      <button
                        type="button"
                        onClick={() => handleRowClick(item)}
                        className="rounded-md bg-zinc-100 px-2.5 py-1 text-[11.5px] font-medium text-zinc-800 hover:bg-zinc-200"
                      >
                        {groupBy === 'session'
                          ? L('打开会话', 'Open session')
                          : selected
                            ? L('取消筛选', 'Remove filter')
                            : L('按此筛选', 'Filter by this')}
                      </button>
                    </div>
                  </div>
                </Disclosure>
              </div>
            );
          })}
        </div>
      ) : (
        /* 桌面 / 平板端：精修可排序表格 */
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-[12.5px]">
            <thead className="sticky top-0 z-10 bg-white">
              <tr className="border-b border-zinc-200 text-[11px] font-medium text-zinc-500">
                <th className="sticky left-0 z-20 min-w-[200px] whitespace-nowrap bg-white py-2.5 pl-2 pr-3 font-medium">
                  {L('名称', 'Name')}
                </th>
                {renderSortHeader('totalTokens', 'Token')}
                {renderSortHeader('share', L('占比', 'Share'))}
                {hasAnyCache && renderSortHeader('cacheHitRate', L('缓存命中', 'Cache Hit'))}
                {renderSortHeader('avgTps', L('输出速度', 'Speed'))}
                {hasAnyTtft && renderSortHeader('ttftP50Ms', L('首字 P50', 'First P50'))}
                {renderSortHeader('turnCount', L('轮次', 'Turns'))}
                {hasAnyCost && renderSortHeader('costUsd', L('费用', 'Cost'))}
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-200/70">
              {visibleItems.map(item => {
                const label = displayLabel(item);
                const sub = displaySublabel(item);
                const ratio = Math.max(2, Math.round((item.totals.totalTokens / maxTokens) * 100));
                const share = item.totals.totalTokens / denominator;
                const cacheRate = item.totals.cacheHitRate ?? computeCacheHitStats(item.totals).rate;
                const selected = isRowSelected(item);
                const canExpand = groupBy === 'model' && Boolean(item.children && item.children.length > 1);
                const isExpanded = Boolean(expandedKeys[item.key]);

                return (
                  <Fragment key={item.key}>
                    <HoverTooltip content={renderTokenBreakdownTooltip(item)} hoverOnly>
                      <tr
                        data-breakdown-row={item.key}
                        data-selected={selected ? 'true' : undefined}
                        onClick={() => handleRowClick(item)}
                        className={`group cursor-pointer transition-colors hover:bg-zinc-50 ${selected ? 'bg-zinc-50/80' : ''}`}
                      >
                        <td
                          className={`sticky left-0 max-w-[290px] py-2.5 pl-2 pr-3 align-middle transition-colors group-hover:bg-zinc-50 ${
                            selected ? 'bg-zinc-50/80 shadow-[inset_2px_0_0_rgb(var(--accent))]' : 'bg-white'
                          }`}
                        >
                          <div className="flex items-center gap-2">
                            {item.unrecorded ? (
                              <span
                                aria-hidden="true"
                                className="h-2 w-2 shrink-0 rounded-full border border-dashed border-zinc-400"
                                style={{ background: UNRECORDED_STRIPE_BACKGROUND }}
                              />
                            ) : (
                              <span
                                aria-hidden="true"
                                className="h-2 w-2 shrink-0 rounded-full"
                                style={{ backgroundColor: itemColorCss(item) }}
                              />
                            )}
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1">
                                <span className={`truncate text-[13px] ${item.unrecorded ? 'font-normal text-zinc-600' : 'font-medium text-zinc-900'}`}>
                                  {label}
                                </span>
                                {canExpand && (
                                  <button
                                    type="button"
                                    data-expand-row={item.key}
                                    aria-expanded={isExpanded}
                                    aria-label={L('展开渠道明细', 'Toggle route details')}
                                    onClick={e => {
                                      e.stopPropagation();
                                      toggleExpand(item.key);
                                    }}
                                    className="grid h-5 w-5 shrink-0 place-items-center rounded text-zinc-400 transition-colors hover:bg-zinc-200/70 hover:text-zinc-900"
                                  >
                                    {isExpanded ? <ChevronDown size={13}/> : <ChevronRight size={13}/>}
                                  </button>
                                )}
                              </div>
                              {sub && (
                                <div
                                  className={`truncate text-[11px] text-zinc-400 ${groupBy === 'project' ? 'font-mono' : ''}`}
                                  title={sub}
                                >
                                  {sub}
                                </div>
                              )}
                            </div>
                          </div>
                        </td>

                        {/* Token + 占比条（Agent Tab 显示模型构成迷你堆叠条） */}
                        <td className="whitespace-nowrap px-3 py-2.5 text-right align-middle tabular-nums">
                          <div className="ml-auto flex max-w-[168px] flex-col items-end gap-1">
                            <span className="font-semibold text-zinc-900">
                              {formatUsageTokens(item.totals.totalTokens)}
                            </span>
                            {groupBy === 'agent' && item.modelMix && item.modelMix.length > 0 ? (
                              <div className="flex h-[3px] w-[112px] overflow-hidden rounded-full bg-zinc-100">
                                {item.modelMix.map(seg => (
                                  <div
                                    key={seg.key}
                                    className="h-full"
                                    style={{
                                      flexGrow: seg.totalTokens,
                                      ...(seg.kind === 'unrecorded'
                                        ? { background: UNRECORDED_STRIPE_BACKGROUND }
                                        : { backgroundColor: colorMaps.model.cssColor(seg.key, seg.kind) })
                                    }}
                                  />
                                ))}
                              </div>
                            ) : (
                              <div className="h-[3px] w-[112px] overflow-hidden rounded-full bg-zinc-100">
                                <div
                                  className="h-full rounded-full"
                                  style={{
                                    width: `${ratio}%`,
                                    ...(item.unrecorded
                                      ? { background: UNRECORDED_STRIPE_BACKGROUND }
                                      : { backgroundColor: itemColorCss(item) })
                                  }}
                                />
                              </div>
                            )}
                          </div>
                        </td>

                        <td className="whitespace-nowrap px-3 py-2.5 text-right align-middle text-[11.5px] tabular-nums text-zinc-500">
                          {formatSharePercent(share)}
                        </td>

                        {hasAnyCache && (
                          <td className="whitespace-nowrap px-3 py-2.5 text-right align-middle tabular-nums" data-row-cache-hit-rate="">
                            {cacheRate !== null && cacheRate !== undefined ? (
                              <span className={cacheRate >= 90 ? 'font-medium text-emerald-600' : cacheRate < 50 ? 'text-amber-600' : 'text-zinc-700'}>
                                {formatPercent(cacheRate)}
                              </span>
                            ) : (
                              <span className="text-zinc-400">—</span>
                            )}
                          </td>
                        )}

                        <td className="whitespace-nowrap px-3 py-2.5 text-right align-middle tabular-nums text-zinc-700">
                          {formatTps(item.totals.avgTps)}
                        </td>

                        {hasAnyTtft && (
                          <td className="whitespace-nowrap px-3 py-2.5 text-right align-middle tabular-nums text-zinc-600">
                            {formatDuration(item.totals.ttftP50Ms)}
                          </td>
                        )}

                        <td className="whitespace-nowrap px-3 py-2.5 text-right align-middle tabular-nums text-zinc-600">
                          {item.totals.turnCount}
                        </td>

                        {hasAnyCost && (
                          <td className="whitespace-nowrap px-3 py-2.5 text-right align-middle tabular-nums text-zinc-600">
                            {formatCost(item.totals.costUsd)}
                          </td>
                        )}
                      </tr>
                    </HoverTooltip>

                    {/* 模型 Tab 展开子行（按渠道 × Agent 拆分，缩进 20px、无圆点） */}
                    {canExpand && isExpanded && item.children?.map(child => {
                      const childShare = child.totals.totalTokens / denominator;
                      const childCache = child.totals.cacheHitRate ?? computeCacheHitStats(child.totals).rate;
                      const childVariant = localizeVariant(child.variant, L);
                      const childSub = [child.rawModel, childVariant].filter(Boolean).join(' · ');
                      const childLabel = item.unrecorded
                        ? child.agentLabel
                        : child.route
                          ? `${child.route} · ${child.agentLabel}`
                          : `${L('直连', 'Direct')} · ${child.agentLabel}`;
                      return (
                        <tr
                          key={child.key}
                          data-breakdown-child={child.key}
                          className="bg-zinc-50/40 text-[12px] text-zinc-600"
                        >
                          <td className="sticky left-0 max-w-[290px] bg-zinc-50/40 py-2 pl-7 pr-3 align-middle">
                            <div className="truncate font-normal text-zinc-700">{childLabel}</div>
                            {childSub && (
                              <div className="truncate font-mono text-[10.5px] text-zinc-400">{childSub}</div>
                            )}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2 text-right align-middle tabular-nums text-zinc-700">
                            {formatUsageTokens(child.totals.totalTokens)}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2 text-right align-middle text-[11px] tabular-nums text-zinc-400">
                            {formatSharePercent(childShare)}
                          </td>
                          {hasAnyCache && (
                            <td className="whitespace-nowrap px-3 py-2 text-right align-middle tabular-nums text-zinc-500">
                              {childCache !== null && childCache !== undefined ? formatPercent(childCache) : '—'}
                            </td>
                          )}
                          <td className="whitespace-nowrap px-3 py-2 text-right align-middle tabular-nums text-zinc-500">
                            {formatTps(child.totals.avgTps)}
                          </td>
                          {hasAnyTtft && (
                            <td className="whitespace-nowrap px-3 py-2 text-right align-middle tabular-nums text-zinc-500">
                              {formatDuration(child.totals.ttftP50Ms)}
                            </td>
                          )}
                          <td className="whitespace-nowrap px-3 py-2 text-right align-middle tabular-nums text-zinc-500">
                            {child.totals.turnCount}
                          </td>
                          {hasAnyCost && (
                            <td className="whitespace-nowrap px-3 py-2 text-right align-middle tabular-nums text-zinc-500">
                              {formatCost(child.totals.costUsd)}
                            </td>
                          )}
                        </tr>
                      );
                    })}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {!showAll && sortedItems.length > INITIAL_ROW_LIMIT && (
        <div className="mt-3 flex justify-center">
          <button
            type="button"
            onClick={() => setShowAll(true)}
            className="rounded-lg px-3 py-1.5 text-[12px] font-medium text-zinc-600 transition-colors hover:bg-zinc-100 hover:text-zinc-900"
          >
            {L(`显示全部 ${sortedItems.length} 项`, `Show all ${sortedItems.length} items`)}
          </button>
        </div>
      )}
    </section>
  );
}
