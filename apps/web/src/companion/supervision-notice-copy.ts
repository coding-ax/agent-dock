import type { Locale } from '@agent-dock/agent-dock-shared';
import { bi, getCurrentLocale } from '../i18n';

export interface SupervisionSystemRoundCopy {
  title: string;
  badge: string;
  description: string;
}

/** 督办回执与系统通知的精简人话文案（纯函数，双语无黑话）。 */
export function supervisionSystemRoundCopy(locale: Locale = getCurrentLocale()): SupervisionSystemRoundCopy {
  return {
    title: bi('督办回报', 'Supervision Update', locale),
    badge: bi('自动督办', 'Auto', locale),
    description: bi(
      '侧边任务有新进展，已汇总回主会话',
      'Updates from side sessions summarized here',
      locale
    )
  };
}
