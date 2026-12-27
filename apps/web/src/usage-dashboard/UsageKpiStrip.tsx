import type { UsageInsights } from '../api';
import { HoverTooltip } from '../HoverTooltip';
import {
  formatCost,
  formatDeltaPct,
  formatDeltaPts,
  formatDuration,
  formatPercent,
  formatTps,
  formatUsageTokens,
  type BiTranslator,
  type DeltaInfo
} from './usage-format';

function DeltaBadge({
  delta,
  polarity
}: {
  delta: DeltaInfo | null;
  polarity: 'neutral' | 'higher-better' | 'lower-better';
}) {
  if (!delta) return null;
  let colorClass = 'text-zinc-500';
  if (delta.direction !== 'flat' && polarity !== 'neutral') {
    const isGood = polarity === 'higher-better' ? delta.direction === 'up' : delta.direction === 'down';
    colorClass = isGood ? 'text-emerald-600' : 'text-red-600';
  }
  return (
    <span className={`text-[11px] font-medium tabular-nums ${colorClass}`}>
      {delta.text}
    </span>
  );
}

function TokenSparkline({ values }: { values: readonly number[] }) {
  if (values.length < 2) return null;
  const max = Math.max(...values, 0);
  if (max <= 0) return null;

  const width = 128;
  const height = 24;
  const padY = 2;
  const usableH = height - padY * 2;
  const stepX = width / (values.length - 1);

  const points = values.map((val, idx) => {
    const x = Number((idx * stepX).toFixed(2));
    const y = Number((height - padY - (Math.max(0, val) / max) * usableH).toFixed(2));
    return { x, y };
  });

  const linePath = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x} ${p.y}`).join(' ');
  const areaPath = `${linePath} L${width} ${height} L0 ${height} Z`;

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      className="mt-1.5 h-6 w-full max-w-[140px] overflow-visible"
      aria-hidden="true"
    >
      <path d={areaPath} fill="rgb(var(--chart-1) / 0.08)"/>
      <path d={linePath} fill="none" stroke="rgb(var(--chart-1))" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
    </svg>
  );
}

function KpiLabel({ label, tooltip }: { label: string; tooltip?: string }) {
  if (!tooltip) {
    return <div className="text-[11.5px] font-medium text-zinc-500">{label}</div>;
  }
  return (
    <HoverTooltip content={<span className="text-[11.5px] text-zinc-700">{tooltip}</span>} hoverOnly>
      <span className="inline-block cursor-help text-[11.5px] font-medium text-zinc-500 decoration-zinc-300 decoration-dotted underline-offset-2 hover:text-zinc-700 hover:underline">
        {label}
      </span>
    </HoverTooltip>
  );
}

export function UsageKpiStrip({
  insights,
  L
}: {
  insights: UsageInsights;
  L: BiTranslator;
}) {
  const cur = insights.kpis.current;
  const prev = insights.kpis.previous;
  const cov = insights.coverage;

  const tokenDelta = formatDeltaPct(cur.totalTokens, prev?.totalTokens);
  const cacheDelta = formatDeltaPts(cur.cacheHitRate, prev?.cacheHitRate);
  const tpsDelta = formatDeltaPct(cur.avgTps, prev?.avgTps);
  const ttftDelta = formatDeltaPct(cur.ttftP50Ms, prev?.ttftP50Ms);
  const sessionDelta = formatDeltaPct(cur.sessionCount, prev?.sessionCount);

  const cacheTooltip = cur.cacheHitRate !== null && cur.cacheHitRate !== undefined
    ? L(
        `缓存命中 ${formatUsageTokens(cur.cacheReadTokens)} / 总输入 ${formatUsageTokens(cur.totalInputTokens ?? cur.inputTokens)}`,
        `Cache read ${formatUsageTokens(cur.cacheReadTokens)} / Total input ${formatUsageTokens(cur.totalInputTokens ?? cur.inputTokens)}`
      )
    : L('缓存读占总输入的比例', 'Share of input tokens served from cache');

  const ttftTooltip = cur.ttftP90Ms
    ? L(`P90 ${formatDuration(cur.ttftP90Ms)}`, `P90 ${formatDuration(cur.ttftP90Ms)}`)
    : L('从发送请求到首字输出的中位耗时', 'Median wait before the first token appears');

  return (
    <section
      aria-label={L('核心指标', 'Key metrics')}
      data-testid="usage-kpi-strip"
      className="grid grid-cols-2 border-b border-zinc-200 py-4 lg:grid-cols-5 lg:divide-x lg:divide-zinc-200"
    >
      {/* 1. 总 Token（带 sparkline，有费用时附带行内次要费用） */}
      <div
        data-usage-kpi-tokens=""
        className="border-b border-r border-zinc-200 pb-3.5 pr-3 lg:border-b-0 lg:border-r-0 lg:pb-0 lg:pr-5"
      >
        <KpiLabel label={L('总 Token', 'Total Tokens')}/>
        <div className="mt-1 flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <span className="text-[22px] font-semibold leading-tight tabular-nums text-zinc-900">
            {formatUsageTokens(cur.totalTokens)}
          </span>
          <DeltaBadge delta={tokenDelta} polarity="neutral"/>
          {cur.costUsd > 0 && (
            <HoverTooltip
              hoverOnly
              content={
                <span className="text-[11.5px] tabular-nums text-zinc-700">
                  {L(`${cov.withCost} / ${cov.totalTurns} 轮有费用数据`, `${cov.withCost} / ${cov.totalTurns} turns include cost`)}
                </span>
              }
            >
              <span className="cursor-help text-[11px] tabular-nums text-zinc-500">
                {formatCost(cur.costUsd)}
              </span>
            </HoverTooltip>
          )}
        </div>
        <TokenSparkline values={insights.kpis.spark}/>
      </div>

      {/* 2. 缓存命中率 */}
      <div
        data-kpi-cache-hit-rate=""
        className="border-b border-zinc-200 pb-3.5 pl-3 lg:border-b-0 lg:px-5 lg:pb-0"
      >
        <KpiLabel label={L('缓存命中率', 'Cache Hit')} tooltip={cacheTooltip}/>
        <div className="mt-1 flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <span className="text-[22px] font-semibold leading-tight tabular-nums text-zinc-900">
            {formatPercent(cur.cacheHitRate)}
          </span>
          <DeltaBadge delta={cacheDelta} polarity="higher-better"/>
        </div>
      </div>

      {/* 3. 输出速度 */}
      <div className="border-b border-r border-zinc-200 py-3.5 pr-3 lg:border-b-0 lg:border-r-0 lg:px-5 lg:py-0">
        <KpiLabel
          label={L('输出速度', 'Output Speed')}
          tooltip={L('按纯生成时间计算，不含等工具和审批', 'Measured over active generation time only')}
        />
        <div className="mt-1 flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <span className="text-[22px] font-semibold leading-tight tabular-nums text-zinc-900">
            {formatTps(cur.avgTps)}
          </span>
          <DeltaBadge delta={tpsDelta} polarity="higher-better"/>
        </div>
      </div>

      {/* 4. 首字延迟 P50 */}
      <div className="border-b border-zinc-200 py-3.5 pl-3 lg:border-b-0 lg:px-5 lg:py-0">
        <KpiLabel label={L('首字延迟 P50', 'First Token P50')} tooltip={ttftTooltip}/>
        <div className="mt-1 flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <span className="text-[22px] font-semibold leading-tight tabular-nums text-zinc-900">
            {formatDuration(cur.ttftP50Ms)}
          </span>
          <DeltaBadge delta={ttftDelta} polarity="lower-better"/>
        </div>
      </div>

      {/* 5. 活跃 */}
      <div className="col-span-2 pt-3.5 lg:col-span-1 lg:pl-5 lg:pt-0">
        <KpiLabel label={L('活跃', 'Activity')}/>
        <div className="mt-1 flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <span className="text-[22px] font-semibold leading-tight tabular-nums text-zinc-900">
            {L(`${cur.sessionCount} 会话`, `${cur.sessionCount} sessions`)}
          </span>
          <DeltaBadge delta={sessionDelta} polarity="neutral"/>
        </div>
        <div className="mt-0.5 text-[11px] tabular-nums text-zinc-500">
          {L(`${cur.turnCount} 轮`, `${cur.turnCount} turns`)}
        </div>
      </div>
    </section>
  );
}
