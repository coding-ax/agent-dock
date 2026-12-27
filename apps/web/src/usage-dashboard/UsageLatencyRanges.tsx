import type { UsageEfficiencyRow } from '../api';
import { HoverTooltip } from '../HoverTooltip';
import {
  formatDuration,
  formatPercent,
  formatTps,
  localizeSliceLabel,
  type BiTranslator
} from './usage-format';
import { UNRECORDED_STRIPE_BACKGROUND, type UsageColorAssignment } from './usage-colors';

const LOG_MIN_MS = 500;
const LOG_MAX_MS = 120_000;
const LOG_MIN = Math.log10(LOG_MIN_MS);
const LOG_MAX = Math.log10(LOG_MAX_MS);

function toLogPercent(ms: number): number {
  const clamped = Math.max(LOG_MIN_MS, Math.min(LOG_MAX_MS, ms));
  return ((Math.log10(clamped) - LOG_MIN) / (LOG_MAX - LOG_MIN)) * 100;
}

const SCALE_TICKS = [
  { ms: 500, label: '0.5s' },
  { ms: 5_000, label: '5s' },
  { ms: 30_000, label: '30s' },
  { ms: 120_000, label: '2m' }
] as const;

export function UsageLatencyRanges({
  rows,
  colorMap,
  L
}: {
  rows: readonly UsageEfficiencyRow[];
  colorMap: UsageColorAssignment;
  L: BiTranslator;
}) {
  if (!rows.length) return null;

  const maxTps = Math.max(1, ...rows.map(r => r.avgTps ?? 0));
  const hasAnyLatency = rows.some(r => r.latency.ttftP50Ms !== null);

  return (
    <section aria-label={L('速度与延迟', 'Speed & Latency')} className="min-w-0">
      <div className="mb-3 flex items-center justify-between gap-2">
        <h3 className="text-[13px] font-semibold text-zinc-800">
          {L('速度与延迟', 'Speed & Latency')}
        </h3>
        <div className="flex items-center gap-3 text-[11px] text-zinc-500">
          <span>{L('输出速度', 'Speed')}</span>
          {hasAnyLatency && (
            <span className="inline-flex items-center gap-1.5">
              <span className="inline-flex items-center gap-1">
                <span aria-hidden="true" className="h-2 w-2 rounded-full bg-zinc-800"/>
                P50
              </span>
              <span className="inline-flex items-center gap-1">
                <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full border border-zinc-500 bg-white"/>
                P90
              </span>
            </span>
          )}
        </div>
      </div>

      <div className="space-y-1.5">
        {rows.map(row => {
          const label = localizeSliceLabel(row, L);
          const isUnrecorded = row.kind === 'unrecorded';
          const tpsPct = row.avgTps && row.avgTps > 0 ? Math.max(4, (row.avgTps / maxTps) * 100) : 0;
          const p50 = row.latency.ttftP50Ms;
          const p90 = row.latency.ttftP90Ms;
          const p50Pos = p50 !== null ? toLogPercent(p50) : null;
          const p90Pos = p90 !== null ? toLogPercent(p90) : null;

          const tooltip = (
            <div className="space-y-0.5 text-[11.5px] tabular-nums">
              <div className="font-semibold text-zinc-900">{label}</div>
              <div className="text-zinc-600">
                {L(
                  `输出 ${formatTps(row.avgTps)} · 首字 P50 ${formatDuration(p50)} · P90 ${formatDuration(p90)}`,
                  `Output ${formatTps(row.avgTps)} · First token P50 ${formatDuration(p50)} · P90 ${formatDuration(p90)}`
                )}
              </div>
              <div className="text-[11px] text-zinc-500">
                {L(
                  `平均整轮 ${formatDuration(row.latency.avgDurationMs)} · ${row.turnCount} 轮`,
                  `Avg turn ${formatDuration(row.latency.avgDurationMs)} · ${row.turnCount} turns`
                )}
              </div>
            </div>
          );

          return (
            <HoverTooltip key={row.key} content={tooltip} hoverOnly>
              <div className="grid h-7 grid-cols-[minmax(124px,164px)_minmax(0,1.05fr)_minmax(0,1fr)] items-center gap-2.5 text-[12px]">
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

                {/* 左半：输出速度条 */}
                <div className="flex min-w-0 items-center gap-1.5">
                  <div className="h-2 flex-1 overflow-hidden rounded-full bg-zinc-100">
                    {tpsPct > 0 && (
                      <div
                        className="h-full rounded-full transition-[width] duration-[var(--dur-panel)] ease-[var(--ease-out-expo)]"
                        style={{ width: `${tpsPct}%`, backgroundColor: 'rgb(var(--chart-1) / 0.6)' }}
                      />
                    )}
                  </div>
                  <span className="w-[68px] shrink-0 whitespace-nowrap text-right text-[11px] tabular-nums text-zinc-600">
                    {formatTps(row.avgTps)}
                  </span>
                </div>

                {/* 右半：首字延迟对数刻度范围图 */}
                <div className="flex min-w-0 items-center gap-1.5">
                  {p50Pos !== null ? (
                    <>
                      <div className="relative h-4 flex-1">
                        <div className="absolute inset-x-0 top-1/2 h-px -translate-y-1/2 bg-zinc-200"/>
                        {p90Pos !== null && p90Pos > p50Pos && (
                          <div
                            className="absolute top-1/2 h-[2px] -translate-y-1/2 rounded-full bg-zinc-400"
                            style={{ left: `${p50Pos}%`, width: `${Math.max(1, p90Pos - p50Pos)}%` }}
                          />
                        )}
                        <span
                          aria-hidden="true"
                          className="absolute top-1/2 h-2 w-2 -translate-x-1/2 -translate-y-1/2 rounded-full"
                          style={{ left: `${p50Pos}%`, backgroundColor: 'rgb(var(--chart-1))' }}
                        />
                        {p90Pos !== null && (
                          <span
                            aria-hidden="true"
                            className="absolute top-1/2 h-1.5 w-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full border border-zinc-500 bg-white"
                            style={{ left: `${p90Pos}%` }}
                          />
                        )}
                      </div>
                      <span className="w-[46px] shrink-0 whitespace-nowrap text-right text-[11px] tabular-nums text-zinc-600">
                        {formatDuration(p50)}
                      </span>
                    </>
                  ) : (
                    <span className="ml-auto text-[11px] text-zinc-400">—</span>
                  )}
                </div>
              </div>
            </HoverTooltip>
          );
        })}
      </div>

      {/* 底部共享对数刻度轴（仅绘制一次） */}
      {hasAnyLatency && (
        <div className="mt-1.5 grid grid-cols-[minmax(124px,164px)_minmax(0,1.05fr)_minmax(0,1fr)] items-center gap-2.5 text-[10px] tabular-nums text-zinc-400">
          <div/>
          <div/>
          <div className="flex items-center gap-1.5">
            <div className="relative h-3.5 flex-1">
              {SCALE_TICKS.map(tick => (
                <span
                  key={tick.label}
                  className="absolute top-0 -translate-x-1/2"
                  style={{ left: `${toLogPercent(tick.ms)}%` }}
                >
                  {tick.label}
                </span>
              ))}
            </div>
            <span className="w-[46px] shrink-0"/>
          </div>
        </div>
      )}
    </section>
  );
}

/**
 * 移动端（< 640px）合并模型效率列表：名称 / 命中率 / 速度 / 首字，零横向溢出。
 */
export function UsageMobileEfficiencyList({
  rows,
  colorMap,
  L
}: {
  rows: readonly UsageEfficiencyRow[];
  colorMap: UsageColorAssignment;
  L: BiTranslator;
}) {
  if (!rows.length) return null;
  return (
    <section aria-label={L('模型效率', 'Model Efficiency')} className="min-w-0">
      <h3 className="mb-2.5 text-[13px] font-semibold text-zinc-800">
        {L('模型效率', 'Model Efficiency')}
      </h3>
      <div className="divide-y divide-zinc-200/70">
        {rows.map(row => {
          const label = localizeSliceLabel(row, L);
          const isUnrecorded = row.kind === 'unrecorded';
          return (
            <div key={row.key} className="flex items-center justify-between gap-2 py-2 text-[12px]">
              <div className="flex min-w-0 items-center gap-1.5">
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
                <span className={`truncate ${isUnrecorded ? 'font-normal text-zinc-600' : 'font-medium text-zinc-800'}`}>
                  {label}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-2.5 text-[11px] tabular-nums text-zinc-500">
                <span>{formatPercent(row.cacheHitRate)}</span>
                <span>{formatTps(row.avgTps)}</span>
                <span>{formatDuration(row.latency.ttftP50Ms)}</span>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
