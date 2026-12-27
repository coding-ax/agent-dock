import { useCallback, type ReactNode } from 'react';
import { dismissToast, showToast, type ToastOptions } from '../Toast';

/**
 * Copilot Hub 提示薄适配层：统一转发至全局单一 FIFO 队列 ToastHost（不再各自挂 Portal）。
 */
export function useHubToast(_anchorRef?: { current: HTMLElement | null }) {
  const dismiss = useCallback(() => {
    dismissToast();
  }, []);

  const show = useCallback((text: string, options: ToastOptions = {}) => {
    showToast(text, options);
  }, []);

  const node: ReactNode = null;
  return { node, show, dismiss };
}
