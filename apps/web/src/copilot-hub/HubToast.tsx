import { useCallback, type ReactNode } from 'react';
import { dismissGlobalToast, showGlobalToast } from '../Toast';

/**
 * 对话区 / 工作流区的轻提示 Hook：已收敛至全站唯一全局 Toast 通道（GlobalToastViewport），
 * 避免与通用 Toast 并存打架；保留 anchorRef 居中与 4 秒「撤销」能力。
 */
export function useHubToast(anchorRef?: { current: HTMLElement | null }) {
  const dismiss = useCallback(() => {
    dismissGlobalToast();
  }, []);

  const show = useCallback(
    (text: string, options: { undo?: () => void; tone?: 'info' | 'error'; durationMs?: number } = {}) => {
      showGlobalToast(text, {
        tone: options.tone ?? 'info',
        ...(options.undo ? { undo: options.undo } : {}),
        ...(options.durationMs !== undefined ? { durationMs: options.durationMs } : {}),
        ...(anchorRef ? { anchorRef } : {})
      });
    },
    [anchorRef]
  );

  const node: ReactNode = null;
  return { node, show, dismiss };
}
