import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode
} from 'react';
import { ChevronDown } from 'lucide-react';
import './AskCardClamp.css';

const FALLBACK_CLAMP_PX = 300;

/** 收起高度同时受固定上限与视口高度约束：手机上约半屏，桌面最多 320px。 */
function resolveClampPx(): number {
  if (typeof window === 'undefined') return FALLBACK_CLAMP_PX;
  return Math.max(180, Math.min(320, Math.round(window.innerHeight * 0.45)));
}

/**
 * 可动画的折叠视口：
 * - 内容始终挂载（收起时 `max-height` 截断 + 同色渐变蒙层），保证原始选项不丢失；
 * - 展开时把 `max-height` 设为实测内容高度，收起时回到视口上限；
 * - 只有内容确实超出上限时才显示蒙层与展开按钮，内容较少时保持原样。
 */
export function AskCardClamp({
  collapsed,
  onToggle,
  expandLabel,
  collapseLabel,
  children
}: {
  collapsed: boolean;
  onToggle(): void;
  expandLabel: string;
  collapseLabel: string;
  children: ReactNode;
}) {
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [contentHeight, setContentHeight] = useState(0);
  const [clampPx, setClampPx] = useState(FALLBACK_CLAMP_PX);
  const [overflowing, setOverflowing] = useState(false);

  const measure = useCallback(() => {
    const element = contentRef.current;
    if (!element) return;
    const nextClamp = resolveClampPx();
    const nextHeight = element.scrollHeight;
    setClampPx(nextClamp);
    setContentHeight(nextHeight);
    setOverflowing(nextHeight > nextClamp + 4);
  }, []);

  useLayoutEffect(() => {
    measure();
  });

  useEffect(() => {
    const element = contentRef.current;
    if (!element || typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    window.addEventListener('resize', measure);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [measure]);

  const clamped = collapsed && overflowing;
  const maxHeight = clamped
    ? `${clampPx}px`
    : contentHeight > 0
      ? `${contentHeight}px`
      : undefined;

  return (
    <div className="ask-card-clamp" data-collapsed={clamped ? 'true' : 'false'} data-overflowing={overflowing ? 'true' : 'false'}>
      <div className="ask-card-clamp__viewport">
        <div
          ref={contentRef}
          className="ask-card-clamp__content"
          style={{ maxHeight }}
          data-ask-clamp-viewport=""
        >
          {children}
        </div>
        {clamped && <div className="ask-card-clamp__mask" aria-hidden="true"/>}
      </div>
      {overflowing && (
        <div className="flex justify-end pt-0.5">
          <button
            type="button"
            data-ask-clamp-toggle=""
            aria-expanded={!collapsed}
            onClick={onToggle}
            className="ask-card-clamp__toggle ui-press inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11.5px] font-medium text-zinc-500 hover:bg-zinc-50 hover:text-zinc-700"
          >
            <ChevronDown size={12} className="ask-card-clamp__chevron shrink-0"/>
            <span>{collapsed ? expandLabel : collapseLabel}</span>
          </button>
        </div>
      )}
    </div>
  );
}
