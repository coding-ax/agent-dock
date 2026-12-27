import type { UsageEfficiencyRow } from '../api';
import { HoverTooltip } from '../HoverTooltip';
import {
  formatPercent,
  formatUsageTokens,
  localizeSliceLabel,
  type BiTranslator
} from './usage-format';
import { UNRECORDED_STRIPE_BACKGROUND, type UsageColorAssignment } from './usage-colors';

function rateColorClass(rate: number | null): string {
  if (rate === null) return 'text-zinc-400';
  if (rate >= 90) return 'text-emerald-600';
  if (rate < 50) return 'text-amber-600';
  return 'text-zinc-700';
}

export function UsageEfficiencyBars({
  rows,
  colorMap,
  L
}: {
  rows: readonly UsageEfficiencyRow[];
  colorMap: UsageColorAssignment;
  L: BiTranslator;
}) {
  if (!rows.length) return null;

  const legendItems = [
    { key: 'fresh', label: L('新输入', 'New Input'), bg: 'rgb(var(--chart-2))' },
    { key: 'cacheRead', label: L('缓存读', 'Cache Read'), bg: 'rgb(var(--chart-3))' },
    { key: 'cacheWrite', label: L('缓存写', 'Cache Write'), bg: 'rgb(var(--chart-3) / 0.5)' },
    { key: 'output', label: L('输出', 'Output'), bg: 'rgb(var(--chart-1))' },
    { key: 'thought', label: L('思考', 'Thinking'), bg: 'rgb(var(--chart-4))' }
  ];

  return (
    <section aria-label={L('Token 结构与缓存', 'Token Mix & Cache')} className="min-w-0">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-[13px] font-semibold text-zinc-800">
          {L('Token 结构与缓存', 'Token Mix & Cache')}
        </h3>
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] text-zinc-500">
          {legendItems.map(item => (
            <span key={item.key} className="inline-flex items-center gap-1">
              <span
                aria-hidden="true"
                className="h-2 w-2 rounded-[2px]"
                style={{ backgroundColor: item.bg }}
              />
              <span>{item.label}</span>
            </span>
          ))}
        </div>
      </div>

      <div className="space-y-1.5">
        {rows.map(row => {
          const label = localizeSliceLabel(row, L);
          const sum = row.freshInputTokens + row.cacheReadTokens + row.cacheWriteTokens + row.outputTokens + row.thoughtTokens;
          const pct = (v: number) => (sum > 0 ? `${((v / sum) * 100).toFixed(1)}%` : '0.0%');
          const tooltip = (
            <div className="min-w-[196px] space-y-1 text-[11.5px] tabular-nums">
              <div className="font-semibold text-zinc-900">{label}</div>
              <div className="space-y-0.5 text-zinc-600">
                <div className="flex justify-between gap-3">
                  <span>{L('新输入', 'New Input')}</span>
                  <span>{formatUsageTokens(row.freshInputTokens)} ({pct(row.freshInputTokens)})</span>
                </div>
                <div className="flex justify-between gap-3">
                  <span>{L('缓存读', 'Cache Read')}</span>
                  <span>{formatUsageTokens(row.cacheReadTokens)} ({pct(row.cacheReadTokens)})</span>
                </div>
                {row.cacheWriteTokens > 0 && (
                  <div className="flex justify-between gap-3">
                    <span>{L('缓存写', 'Cache Write')}</span>
                    <span>{formatUsageTokens(row.cacheWriteTokens)} ({pct(row.cacheWriteTokens)})</span>
                  </div>
                )}
                <div className="flex justify-between gap-3">
                  <span>{L('输出', 'Output')}</span>
                  <span>{formatUsageTokens(row.outputTokens)} ({pct(row.outputTokens)})</span>
                </div>
                {row.thoughtTokens > 0 && (
                  <div className="flex justify-between gap-3">
                    <span>{L('思考', 'Thinking')}</span>
                    <span>{formatUsageTokens(row.thoughtTokens)} ({pct(row.thoughtTokens)})</span>
                  </div>
                )}
              </div>
              <div className="border-t border-zinc-200/80 pt-1 text-[11px] text-zinc-500">
                {L(`归一化总输入 ${formatUsageTokens(row.totalInputTokens)}`, `Normalized input ${formatUsageTokens(row.totalInputTokens)}`)}
              </div>
            </div>
          );

          const isUnrecorded = row.kind === 'unrecorded';
          return (
            <HoverTooltip key={row.key} content={tooltip} hoverOnly>
              <div className="grid h-7 grid-cols-[minmax(120px,164px)_1fr_48px] items-center gap-2.5 text-[12px]">
                <div className="flex min-w-0 items-center gap-1.5" title={label}>
                  {isUnrecorded ? (
                    <span
                      aria-hidden="true"
                      className="h-2 w-2 shrink-0 rounded-full border border-dashed border-zinc-400"
                      style={{ background: UNRECORDED_STRIPE_BACKGROUND }}
                    />
                  ) : (
                    <span
                      aria-hidden="true"
                      className="h-2 w-2 shrink-0 rounded-full"
                      style={{ backgroundColor: colorMap.cssColor(row.key, row.kind) }}
                    />
                  )}
                  <span className={`truncate ${isUnrecorded ? 'font-normal text-zinc-600' : 'text-zinc-800'}`}>
                    {label}
                  </span>
                </div>

                <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-zinc-100">
                  {sum > 0 && (
                    <>
                      {row.freshInputTokens > 0 && (
                        <div
                          className="h-full transition-[flex-grow] duration-[var(--dur-panel)] ease-[var(--ease-out-expo)]"
                          style={{ flexGrow: row.freshInputTokens, backgroundColor: 'rgb(var(--chart-2))' }}
                        />
                      )}
                      {row.cacheReadTokens > 0 && (
                        <div
                          className="h-full transition-[flex-grow] duration-[var(--dur-panel)] ease-[var(--ease-out-expo)]"
                          style={{ flexGrow: row.cacheReadTokens, backgroundColor: 'rgb(var(--chart-3))' }}
                        />
                      )}
                      {row.cacheWriteTokens > 0 && (
                        <div
                          className="h-full transition-[flex-grow] duration-[var(--dur-panel)] ease-[var(--ease-out-expo)]"
                          style={{ flexGrow: row.cacheWriteTokens, backgroundColor: 'rgb(var(--chart-3) / 0.5)' }}
                        />
                      )}
                      {row.outputTokens > 0 && (
                        <div
                          className="h-full transition-[flex-grow] duration-[var(--dur-panel)] ease-[var(--ease-out-expo)]"
                          style={{ flexGrow: row.outputTokens, backgroundColor: 'rgb(var(--chart-1))' }}
                        />
                      )}
                      {row.thoughtTokens > 0 && (
                        <div
                          className="h-full transition-[flex-grow] duration-[var(--dur-panel)] ease-[var(--ease-out-expo)]"
                          style={{ flexGrow: row.thoughtTokens, backgroundColor: 'rgb(var(--chart-4))' }}
                        />
                      )}
                    </>
                  )}
                </div>

                <span className={`text-right text-[11.5px] font-medium tabular-nums ${rateColorClass(row.cacheHitRate)}`}>
                  {formatPercent(row.cacheHitRate)}
                </span>
              </div>
            </HoverTooltip>
          );
        })}
      </div>
    </section>
  );
}
