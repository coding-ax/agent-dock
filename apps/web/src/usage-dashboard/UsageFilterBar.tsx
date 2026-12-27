import { DatePicker } from 'antd';
import dayjs from 'dayjs';
import { X } from 'lucide-react';
import type { Agent } from '../api';
import { CustomSelect } from '../CustomSelect';
import { Disclosure } from '../Disclosure';
import { UsageSegmented } from './UsageSegmented';
import type { BiTranslator, UsageDashboardFilter, UsageRangePreset } from './usage-format';

export interface ActiveCrossFilterChip {
  kind: 'model' | 'project';
  label: string;
  onRemove(): void;
}

export function UsageFilterBar({
  filter,
  agents,
  isTouchOrMobile,
  chips,
  onSelectPreset,
  onChangeDateRange,
  onChangeAgent,
  onClearAllChips,
  L
}: {
  filter: UsageDashboardFilter;
  agents: Agent[];
  isTouchOrMobile: boolean;
  chips: ActiveCrossFilterChip[];
  onSelectPreset(preset: Exclude<UsageRangePreset, 'custom'>): void;
  onChangeDateRange(from: string, to: string): void;
  onChangeAgent(agentId: string): void;
  onClearAllChips(): void;
  L: BiTranslator;
}) {
  const presetValue = filter.preset === 'custom' ? ('' as UsageRangePreset) : filter.preset;
  const rangeValue: [dayjs.Dayjs, dayjs.Dayjs] | null = filter.from && filter.to
    ? [dayjs(filter.from, 'YYYY-MM-DD'), dayjs(filter.to, 'YYYY-MM-DD')]
    : null;

  return (
    <div className="border-b border-zinc-200 bg-white sm:sticky sm:top-0 sm:z-20">
      <div className="flex flex-col gap-2 px-3.5 py-2.5 sm:flex-row sm:flex-wrap sm:items-center sm:px-5">
        <UsageSegmented
          ariaLabel={L('时间范围', 'Date range')}
          value={presetValue}
          onChange={next => {
            if (next !== 'custom') onSelectPreset(next);
          }}
          fullWidth={isTouchOrMobile}
          options={[
            { value: 'today', label: L('今天', 'Today') },
            { value: '7d', label: L('7 天', '7D') },
            { value: '30d', label: L('30 天', '30D') },
            { value: 'all', label: L('全部', 'All') }
          ]}
        />

        <div data-testid="usage-date-range" className="w-full sm:w-auto">
          <DatePicker.RangePicker
            aria-label={L('自定义日期范围', 'Custom date range')}
            format="YYYY-MM-DD"
            allowClear={false}
            size="small"
            inputReadOnly={isTouchOrMobile}
            placeholder={[L('开始日期', 'Start date'), L('结束日期', 'End date')]}
            value={rangeValue}
            onChange={dates => {
              if (!dates || !dates[0] || !dates[1]) return;
              onChangeDateRange(dates[0].format('YYYY-MM-DD'), dates[1].format('YYYY-MM-DD'));
            }}
            className="h-9 w-full sm:h-8 sm:w-[236px]"
          />
        </div>

        <CustomSelect
          testId="usage-agent-filter"
          ariaLabel={L('按 Agent 筛选', 'Filter by Agent')}
          value={filter.agentId ?? ''}
          onChange={onChangeAgent}
          popupMinWidth={200}
          options={[
            { value: '', label: L('全部 Agent', 'All Agents') },
            ...agents.map(a => ({ value: a.id, label: a.name }))
          ]}
          className="h-9 w-full text-[12px] text-zinc-700 sm:ml-auto sm:h-8 sm:w-auto sm:min-w-[152px]"
        />
      </div>

      {/* 交叉过滤 Chip 行：仅在有模型/项目过滤时以 0fr→1fr 平滑展开 */}
      <Disclosure open={chips.length > 0}>
        <div
          data-testid="usage-cross-filter-bar"
          className="flex items-center gap-2 overflow-x-auto border-t border-zinc-200/70 px-3.5 py-2 sm:px-5"
        >
          <div className="flex shrink-0 items-center gap-1.5">
            {chips.map(chip => (
              <span
                key={`${chip.kind}:${chip.label}`}
                data-cross-filter-chip={chip.kind}
                className="inline-flex min-h-[28px] items-center gap-1.5 rounded-md border border-zinc-200 bg-zinc-50 px-2 py-0.5 text-[11.5px] font-medium text-zinc-800"
              >
                <span className="max-w-[220px] truncate">{chip.label}</span>
                <button
                  type="button"
                  onClick={chip.onRemove}
                  aria-label={L(`移除筛选 ${chip.label}`, `Remove filter ${chip.label}`)}
                  className="grid h-5 w-5 place-items-center rounded text-zinc-400 transition-colors hover:bg-zinc-200/70 hover:text-zinc-900"
                >
                  <X size={12}/>
                </button>
              </span>
            ))}
          </div>
          {chips.length >= 2 && (
            <button
              type="button"
              onClick={onClearAllChips}
              className="ml-auto shrink-0 rounded px-1.5 py-0.5 text-[11.5px] font-medium text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900"
            >
              {L('清除全部', 'Clear all')}
            </button>
          )}
        </div>
      </Disclosure>
    </div>
  );
}
