import { useQuery } from '@tanstack/react-query';
import {
  DEFAULT_TASK_RECOVERY_CONFIG,
  type TaskRecoveryConfig,
  type TaskRecoveryMode
} from '@agent-dock/agent-dock-shared';
import { api } from './api';
import { useT } from './i18n';
import type { WebMessageKey } from './i18n/messages';

export type UpdateRestartTarget = 'service' | 'desktop';

export const TASK_RECOVERY_CONFIG_QUERY_KEY = ['task-recovery-config'] as const;

export function normalizeTaskRecoveryModeForCopy(raw: unknown): TaskRecoveryMode {
  if (raw === 'auto' || raw === 'confirm' || raw === 'off') return raw;
  return DEFAULT_TASK_RECOVERY_CONFIG.mode;
}

export function getUpdateRestartDescriptionKey(
  target: UpdateRestartTarget,
  mode: TaskRecoveryMode
): WebMessageKey {
  return `update.restartDesc.${target}.${mode}`;
}

export function useTaskRecoveryMode(enabled: boolean): TaskRecoveryMode {
  const query = useQuery<{ config: TaskRecoveryConfig }>({
    queryKey: TASK_RECOVERY_CONFIG_QUERY_KEY,
    queryFn: api.taskRecoveryConfig,
    enabled,
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: false
  });
  return normalizeTaskRecoveryModeForCopy(query.data?.config?.mode);
}

export function useUpdateRestartDescription(
  target: UpdateRestartTarget,
  enabled: boolean
): string {
  const t = useT();
  const mode = useTaskRecoveryMode(enabled);
  return t(getUpdateRestartDescriptionKey(target, mode));
}
