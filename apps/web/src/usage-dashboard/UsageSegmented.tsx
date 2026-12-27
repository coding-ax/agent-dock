import type { ReactNode } from 'react';

export interface UsageSegmentedOption<T extends string = string> {
  value: T;
  label: ReactNode;
  ariaLabel?: string;
}

/**
 * 看板专用轻量滑动分段控件：
 * - 激活态统一使用 `bg-accent text-accent-fg`（随 20 套主题自动适配）
 * - 纯 CSS `transform` 滑动底块（`--dur-base` / `--ease-swift`），零重排
 * - 支持 `radiogroup` 与 `tablist` 两种无障碍角色
 */
export function UsageSegmented<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  role = 'radiogroup',
  size = 'sm',
  className = '',
  fullWidth = false
}: {
  options: ReadonlyArray<UsageSegmentedOption<NoInfer<T>>>;
  value: T;
  onChange(next: NoInfer<T>): void;
  ariaLabel?: string;
  role?: 'radiogroup' | 'tablist';
  size?: 'xs' | 'sm';
  className?: string;
  fullWidth?: boolean;
}) {
  const count = Math.max(1, options.length);
  const activeIndex = options.findIndex(o => o.value === value);
  const hasActive = activeIndex >= 0;
  const inset = 2;
  const itemHeight = size === 'xs'
    ? 'min-h-[32px] sm:min-h-0 sm:h-6 px-2 text-[11.5px]'
    : 'min-h-[36px] sm:min-h-0 sm:h-7 px-2.5 text-[12px]';

  return (
    <div
      role={role}
      aria-label={ariaLabel}
      className={`relative grid items-center rounded-lg border border-zinc-200 bg-zinc-50 p-0.5 ${fullWidth ? 'w-full' : 'w-auto'} ${className}`}
      style={{ gridTemplateColumns: `repeat(${count}, minmax(0, 1fr))` }}
    >
      {hasActive && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute rounded-md bg-accent transition-transform duration-[var(--dur-base)] ease-[var(--ease-swift)]"
          style={{
            top: inset,
            bottom: inset,
            left: inset,
            width: `calc((100% - ${inset * 2}px) / ${count})`,
            transform: `translateX(${activeIndex * 100}%)`
          }}
        />
      )}
      {options.map(option => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            role={role === 'tablist' ? 'tab' : 'radio'}
            aria-checked={role === 'radiogroup' ? active : undefined}
            aria-selected={role === 'tablist' ? active : undefined}
            aria-label={option.ariaLabel}
            onClick={() => onChange(option.value)}
            className={`relative z-10 flex items-center justify-center gap-1.5 whitespace-nowrap rounded-md font-medium transition-colors duration-[var(--dur-fast)] touch-manipulation ${itemHeight} ${
              active ? 'text-accent-fg' : 'text-zinc-600 hover:text-zinc-900'
            }`}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
