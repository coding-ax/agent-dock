import { memo } from 'react';
import type {
  CardSlotName,
  OutputPluginAccentTone,
  ResolvedCardSlotEntry,
  ResolvedCardSlotsBundle
} from '@agent-dock/agent-dock-shared';

const slotBadgeTone: Record<OutputPluginAccentTone, string> = {
  sky: 'border-sky-200 bg-sky-50 text-sky-700 dark:text-sky-300',
  emerald: 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:text-emerald-300',
  amber: 'border-amber-200 bg-amber-50 text-amber-800 dark:text-amber-300',
  rose: 'border-red-200 bg-red-50 text-red-700 dark:text-red-300',
  violet: 'border-blue-200 bg-blue-50 text-blue-700 dark:text-blue-300',
  zinc: 'border-zinc-200 bg-zinc-100/80 text-zinc-700'
};

/**
 * 统一的只读卡片命名插槽渲染原语（与飞书 `card-slots.ts` 双端对齐）：
 * - `header-extra`：紧凑轻胶囊标签，贴合卡片顶栏或标准回复上方；
 * - `metrics`：克制的单行键值指标条，无套娃卡片；
 * - `footer`：轻量低噪声注脚条，位于卡片底部。
 */
export const CardSlotStrip = memo(function CardSlotStrip({
  bundle,
  slot,
  className = ''
}: {
  bundle?: ResolvedCardSlotsBundle | null;
  slot: CardSlotName;
  className?: string;
}) {
  const entries: readonly ResolvedCardSlotEntry[] | undefined = bundle?.slots?.[slot];
  if (!entries?.length) return null;

  if (slot === 'header-extra') {
    return (
      <div
        data-card-slot="header-extra"
        data-card-slot-host={bundle?.host}
        className={`flex flex-wrap items-center gap-1.5 ${className}`.trim()}
      >
        {entries.flatMap(entry =>
          entry.items.map((item, idx) => (
            <span
              key={`${entry.pluginId}:${entry.slotId}:${idx}`}
              data-card-slot-plugin={entry.pluginId}
              className={`inline-flex max-w-full items-center gap-1 rounded-full border px-2 py-px text-[11px] font-medium leading-4 ${slotBadgeTone[entry.tone] ?? slotBadgeTone.zinc}`}
            >
              {item.label && <span className="opacity-75">{item.label}</span>}
              <span className="truncate">{item.text}</span>
            </span>
          ))
        )}
      </div>
    );
  }

  if (slot === 'metrics') {
    return (
      <div
        data-card-slot="metrics"
        data-card-slot-host={bundle?.host}
        className={`flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] leading-5 text-zinc-600 ${className}`.trim()}
      >
        {entries.flatMap(entry =>
          entry.items.map((item, idx) => (
            <span
              key={`${entry.pluginId}:${entry.slotId}:${idx}`}
              data-card-slot-plugin={entry.pluginId}
              className="inline-flex items-baseline gap-1"
            >
              {item.label && <span className="text-[11px] text-zinc-500">{item.label}</span>}
              <span className="font-medium tabular-nums text-zinc-800">{item.text}</span>
            </span>
          ))
        )}
      </div>
    );
  }

  return (
    <div
      data-card-slot="footer"
      data-card-slot-host={bundle?.host}
      className={`space-y-0.5 text-[11.5px] leading-4 text-zinc-500 ${className}`.trim()}
    >
      {entries.map(entry => (
        <div
          key={`${entry.pluginId}:${entry.slotId}`}
          data-card-slot-plugin={entry.pluginId}
          className="flex flex-wrap items-baseline gap-x-1.5 [overflow-wrap:anywhere]"
        >
          {entry.items.map((item, idx) => (
            <span key={idx}>
              {item.label ? `${item.label}：${item.text}` : item.text}
            </span>
          ))}
        </div>
      ))}
    </div>
  );
});
