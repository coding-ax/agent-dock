import { memo } from 'react';
import { X } from 'lucide-react';
import { useBi } from '../i18n';

export interface MobileToastState {
  id: number;
  text: string;
  tone?: 'info' | 'success' | 'error';
  undo?: () => void;
}

/**
 * 移动端提示薄适配组件：主流程已收口至全局单一 ToastHost（Toast.tsx）。
 * 保留本组件供既有单测与独立场景复用，样式与全局 Toast 保持一致。
 */
export const MobileToast = memo(function MobileToast({
  toast,
  onDismiss
}: {
  toast: MobileToastState | null;
  onDismiss(): void;
}) {
  const L = useBi();
  if (!toast) return null;
  const isError = toast.tone === 'error';
  return (
    <div
      role={isError ? 'alert' : 'status'}
      aria-live={isError ? 'assertive' : 'polite'}
      data-testid="mobile-toast"
      data-tone={toast.tone ?? 'info'}
      className="pointer-events-none absolute inset-x-4 bottom-[calc(var(--m-tab,50px)+var(--m-sab,0px)+12px)] z-[80] flex justify-center"
    >
      <div
        className={`ui-global-toast pointer-events-auto inline-flex h-9 max-w-full items-center gap-2.5 rounded-full bg-zinc-900 px-4 text-body font-medium text-zinc-50 shadow-3 ${
          isError ? 'ui-hub-toast-error' : ''
        }`}
      >
        {isError && <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-danger"/>}
        <span className="truncate">{toast.text}</span>
        {toast.undo && (
          <button
            type="button"
            data-testid="mobile-toast-undo"
            onClick={() => {
              const fn = toast.undo;
              onDismiss();
              fn?.();
            }}
            className="ui-press shrink-0 font-medium text-zinc-50 underline underline-offset-2 active:opacity-80"
          >
            {L('撤销', 'Undo')}
          </button>
        )}
        {isError && (
          <button
            type="button"
            aria-label={L('关闭提示', 'Dismiss notification')}
            onClick={onDismiss}
            className="ui-press -mr-1 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-zinc-50 opacity-80 hover:opacity-100"
          >
            <X size={14} strokeWidth={1.75}/>
          </button>
        )}
      </div>
    </div>
  );
});
