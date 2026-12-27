import { useMemo, useState } from 'react';
import { HoverTooltip } from '../HoverTooltip';
import { UsageSegmented } from './UsageSegmented';
import { formatUsageTokens, type BiTranslator } from './usage-format';

type HeatmapMetric = 'turns' | 'tokens';

const DAY_LABELS_ZH = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'] as const;
const DAY_LABELS_EN = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const;
const ALPHA_LEVELS = [0, 0.15, 0.35, 0.6, 0.9] as const;

function computeQuantileThresholds(grid: readonly (readonly number[])[]): [number, number, number] {
  const nonZero: number[] = [];
  for (const row of grid) {
    for (const val of row) {
      if (val > 0) nonZero.push(val);
    }
  }
  if (!nonZero.length) return [1, 2, 3];
  nonZero.sort((a, b) => a - b);
  const pick = (p: number) => nonZero[Math.min(nonZero.length - 1, Math.floor((nonZero.length - 1) * p))]!;
  return [pick(0.25), pick(0.5), pick(0.75)];
}

function alphaForValue(value: number, thresholds: readonly [number, number, number]): number {
  if (value <= 0) return ALPHA_LEVELS[0];
  if (value <= thresholds[0]) return ALPHA_LEVELS[1];
  if (value <= thresholds[1]) return ALPHA_LEVELS[2];
  if (value <= thresholds[2]) return ALPHA_LEVELS[3];
  return ALPHA_LEVELS[4];
}

export function UsageActivityHeatmap({
  activity,
  isPhone,
  L
}: {
  activity: { turns: number[][]; tokens: number[][] } | null;
  isPhone: boolean;
  L: BiTranslator;
}) {
  const [metric, setMetric] = useState<HeatmapMetric>('turns');

  const grid = activity ? (metric === 'turns' ? activity.turns : activity.tokens) : null;
  const thresholds = useMemo(() => (grid ? computeQuantileThresholds(grid) : [1, 2, 3] as [number, number, number]), [grid]);

  const hourlyTotals = useMemo(() => {
    if (!activity) return [];
    return Array.from({ length: 24 }, (_, hour) => {
      let turns = 0;
      let tokens = 0;
      for (let d = 0; d < 7; d += 1) {
        turns += activity.turns[d]?.[hour] ?? 0;
        tokens += activity.tokens[d]?.[hour] ?? 0;
      }
      return { hour, turns, tokens };
    });
  }, [activity]);

  if (!activity || !grid) return null;

  const maxHourly = Math.max(1, ...hourlyTotals.map(h => (metric === 'turns' ? h.turns : h.tokens)));

  return (
    <section
      aria-label={L('活跃时段', 'Active Hours')}
      data-testid="usage-activity-heatmap"
      className="border-t border-zinc-200 pt-6"
    >
      <div className="mb-3 flex items-center justify-between gap-2">
        <h3 className="text-[13px] font-semibold text-zinc-800">
          {L('活跃时段', 'Active Hours')}
        </h3>
        <UsageSegmented
          size="xs"
          ariaLabel={L('热力图度量', 'Activity metric')}
          value={metric}
          onChange={setMetric}
          options={[
            { value: 'turns', label: L('轮次', 'Turns') },
            { value: 'tokens', label: 'Token' }
          ]}
        />
      </div>

      {isPhone ? (
        /* 手机视口（< 640px）：24 列单行时段分布柱 */
        <div data-testid="usage-hourly-bars">
          <div className="flex h-20 items-end gap-[3px]">
            {hourlyTotals.map(h => {
              const val = metric === 'turns' ? h.turns : h.tokens;
              const pct = val > 0 ? Math.max(8, Math.round((val / maxHourly) * 100)) : 3;
              const nextHour = String((h.hour + 1) % 24).padStart(2, '0');
              const curHour = String(h.hour).padStart(2, '0');
              return (
                <HoverTooltip
                  key={h.hour}
                  hoverOnly
                  content={
                    <span className="text-[11.5px] tabular-nums text-zinc-700">
                      {`${curHour}:00–${nextHour}:00 · ${L(`${h.turns} 轮`, `${h.turns} turns`)} · ${formatUsageTokens(h.tokens)}`}
                    </span>
                  }
                >
                  <div className="flex h-full flex-1 items-end">
                    <div
                      className="w-full rounded-t-[2px] transition-[height] duration-[var(--dur-panel)] ease-[var(--ease-out-expo)]"
                      style={{
                        height: `${pct}%`,
                        backgroundColor: val > 0 ? 'rgb(var(--chart-1) / 0.72)' : 'rgb(var(--zinc-100))'
                      }}
                    />
                  </div>
                </HoverTooltip>
              );
            })}
          </div>
          <div className="mt-1 grid grid-cols-24 text-[10px] tabular-nums text-zinc-400" style={{ gridTemplateColumns: 'repeat(24, minmax(0, 1fr))' }}>
            {Array.from({ length: 24 }, (_, hour) => (
              <span key={hour} className="text-center">
                {hour === 0 || hour === 6 || hour === 12 || hour === 18 ? hour : ''}
              </span>
            ))}
          </div>
        </div>
      ) : (
        /* 桌面/平板：7 行 × 24 列热力格 */
        <div className="space-y-1">
          <div
            className="grid items-center gap-[2px] pl-9 text-[10px] tabular-nums text-zinc-400"
            style={{ gridTemplateColumns: 'repeat(24, minmax(0, 1fr))' }}
          >
            {Array.from({ length: 24 }, (_, hour) => (
              <span key={hour} className="text-center leading-none">
                {hour === 0 || hour === 6 || hour === 12 || hour === 18 ? hour : ''}
              </span>
            ))}
          </div>
          <div className="space-y-[2px]">
            {Array.from({ length: 7 }, (_, dayIdx) => {
              const dayLabel = L(DAY_LABELS_ZH[dayIdx]!, DAY_LABELS_EN[dayIdx]!);
              return (
                <div key={dayIdx} className="flex items-center gap-2">
                  <span className="w-7 shrink-0 text-right text-[11px] text-zinc-500">
                    {dayLabel}
                  </span>
                  <div
                    className="grid flex-1 gap-[2px]"
                    style={{ gridTemplateColumns: 'repeat(24, minmax(0, 1fr))' }}
                  >
                    {Array.from({ length: 24 }, (_, hour) => {
                      const val = grid[dayIdx]?.[hour] ?? 0;
                      const turns = activity.turns[dayIdx]?.[hour] ?? 0;
                      const tokens = activity.tokens[dayIdx]?.[hour] ?? 0;
                      const alpha = alphaForValue(val, thresholds);
                      const curHour = String(hour).padStart(2, '0');
                      const nextHour = String((hour + 1) % 24).padStart(2, '0');
                      return (
                        <HoverTooltip
                          key={hour}
                          hoverOnly
                          content={
                            <span className="text-[11.5px] tabular-nums text-zinc-700">
                              {`${dayLabel} ${curHour}:00–${nextHour}:00 · ${L(`${turns} 轮`, `${turns} turns`)} · ${formatUsageTokens(tokens)}`}
                            </span>
                          }
                        >
                          <div
                            className="aspect-square max-h-[22px] w-full rounded-[2px] transition-opacity duration-[var(--dur-fast)] hover:ring-1 hover:ring-zinc-400"
                            style={{
                              backgroundColor: alpha > 0
                                ? `rgb(var(--chart-1) / ${alpha})`
                                : 'rgb(var(--zinc-100))'
                            }}
                          />
                        </HoverTooltip>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}
