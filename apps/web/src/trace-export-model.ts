import type { Locale } from '@agent-dock/agent-dock-shared';
import type { Session, Task } from './api';
import { bi } from './i18n';
import { busyStates } from './session-states';

export type TraceExportScope = 'session' | 'task';
export type TraceExportFormat = 'md' | 'json';
export type TraceExportLang = 'zh' | 'en';

export const ACTIVE_TASK_STATUSES = new Set(['queued', 'running']);

export function localeToTraceLang(locale: Locale): TraceExportLang {
  return locale === 'en-US' ? 'en' : 'zh';
}

export function buildTraceExportUrl(input: {
  sessionId: string;
  scope: TraceExportScope;
  taskId?: string;
  format: TraceExportFormat;
  lang: TraceExportLang;
}): string {
  const params = new URLSearchParams({
    scope: input.scope,
    format: input.format,
    lang: input.lang
  });
  if (input.scope === 'task' && input.taskId) {
    params.set('taskId', input.taskId);
  }
  return `/api/sessions/${encodeURIComponent(input.sessionId)}/trace/export?${params.toString()}`;
}

export function parseContentDispositionFilename(header: string | null | undefined, fallback: string): string {
  if (!header) return fallback;
  const starMatch = header.match(/filename\*\s*=\s*UTF-8''([^;]+)/i);
  if (starMatch?.[1]) {
    try {
      const decoded = decodeURIComponent(starMatch[1].trim());
      if (decoded) return decoded;
    } catch { /* fall through */ }
  }
  const quotedMatch = header.match(/filename\s*=\s*"([^"]+)"/i);
  if (quotedMatch?.[1]?.trim()) return quotedMatch[1].trim();
  const bareMatch = header.match(/filename\s*=\s*([^;\s]+)/i);
  if (bareMatch?.[1]?.trim()) return bareMatch[1].trim();
  return fallback;
}

export interface TraceTaskOption {
  id: string;
  index: number;
  status: string;
  statusLabel: string;
  promptPreview: string;
  createdAt: string;
  updatedAt: string;
  inProgress: boolean;
}

export function traceTaskStatusLabel(status: string, locale: Locale): string {
  switch (status) {
    case 'queued': return bi('排队中', 'Queued', locale);
    case 'running': return bi('执行中', 'Running', locale);
    case 'completed': return bi('已完成', 'Completed', locale);
    case 'failed': return bi('失败', 'Failed', locale);
    case 'interrupted': return bi('已中断', 'Interrupted', locale);
    case 'cancelled': return bi('已取消', 'Cancelled', locale);
    default: return status;
  }
}

export function buildTraceTaskOptions(tasks: readonly Task[], locale: Locale): TraceTaskOption[] {
  const chronological = [...tasks].sort((left, right) => {
    const cmp = left.createdAt.localeCompare(right.createdAt);
    return cmp || left.id.localeCompare(right.id);
  });
  return chronological.map((task, idx) => {
    const flat = task.prompt.replace(/\s+/g, ' ').trim();
    const promptPreview = flat.length > 72 ? `${flat.slice(0, 72).trimEnd()}…` : (flat || bi('（无文本提示词）', '(Empty prompt)', locale));
    return {
      id: task.id,
      index: idx + 1,
      status: task.status,
      statusLabel: traceTaskStatusLabel(task.status, locale),
      promptPreview,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      inProgress: ACTIVE_TASK_STATUSES.has(task.status)
    };
  });
}

export function isTraceExportInProgress(input: {
  session: Pick<Session, 'state'>;
  scope: TraceExportScope;
  tasks: readonly TraceTaskOption[];
  selectedTaskId?: string;
}): boolean {
  const sessionBusy = busyStates.has(input.session.state);
  if (input.scope === 'task') {
    const selected = input.tasks.find(item => item.id === input.selectedTaskId);
    if (!selected) return sessionBusy;
    const isLatest = input.tasks.at(-1)?.id === selected.id;
    return selected.inProgress || (isLatest && sessionBusy);
  }
  return sessionBusy || input.tasks.some(item => item.inProgress);
}

export function fallbackTraceFilename(input: {
  sessionId: string;
  scope: TraceExportScope;
  taskId?: string;
  format: TraceExportFormat;
}): string {
  const ext = input.format === 'json' ? 'json' : 'md';
  const safeSession = input.sessionId.replace(/[^a-zA-Z0-9._-]+/g, '_');
  if (input.scope === 'task' && input.taskId) {
    const safeTask = input.taskId.replace(/[^a-zA-Z0-9._-]+/g, '_');
    return `agent-dock-trace-${safeSession}-${safeTask}.${ext}`;
  }
  return `agent-dock-trace-${safeSession}.${ext}`;
}
