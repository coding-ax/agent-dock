import type { Locale } from '@agent-dock/agent-dock-shared';
import type { Session } from './api';
import { bi, getCurrentLocale } from './i18n';
import type { OptimisticMessage } from './timeline';

export type DraftSubmitPhase = 'creating' | 'uploading' | 'sending';

/**
 * 将刚创建好的会话立即写入 React Query ['sessions'] 缓存，
 * 避免 onCreated → selectSession 时因 primarySession 尚未出现在列表缓存而停留在空白首页。
 */
export function upsertSessionSnapshot(sessions: Session[] | undefined, session: Session): Session[] {
  if (!sessions?.length) return [session];
  const index = sessions.findIndex(item => item.id === session.id);
  if (index < 0) return [session, ...sessions];
  const next = [...sessions];
  next[index] = { ...next[index]!, ...session };
  return next;
}

/**
 * 将跨页面交接的首条乐观消息合并到 SessionPane 的本地乐观列表，
 * 按 id 与 taskId 双重去重，避免 React StrictMode 双调用或重复消费产生双条气泡。
 */
export function mergePendingOptimisticMessages(
  current: OptimisticMessage[],
  incoming: readonly OptimisticMessage[] | undefined
): OptimisticMessage[] {
  if (!incoming?.length) return current;
  const seenIds = new Set(current.map(item => item.id));
  const seenTaskIds = new Set(current.flatMap(item => (item.taskId ? [item.taskId] : [])));
  const additions = incoming.filter(item => {
    if (seenIds.has(item.id)) return false;
    if (item.taskId && seenTaskIds.has(item.taskId)) return false;
    seenIds.add(item.id);
    if (item.taskId) seenTaskIds.add(item.taskId);
    return true;
  });
  return additions.length ? [...current, ...additions] : current;
}

/**
 * 新建会话 / 首页草稿提交中的按钮文案：按当前阶段给出克制且诚实的即时反馈。
 */
export function resolveDraftSubmitLabel(
  phase: DraftSubmitPhase | undefined,
  companion: boolean,
  locale: Locale = getCurrentLocale()
): string {
  if (phase === 'uploading') {
    return bi('上传附件…', 'Uploading…', locale);
  }
  if (phase === 'sending' || companion) {
    return bi('发送中…', 'Sending…', locale);
  }
  return bi('创建中…', 'Creating…', locale);
}

/**
 * ActivityPanel 首个输出前的等待文案：
 * - 新建会话后台启动 Agent 期间明确告知「正在启动 Agent」，不再让人以为卡死；
 * - Agent 就绪进入思考后无缝切为「处理中」。
 */
export function resolveActivityPendingLabel(
  sessionState: string | undefined,
  elapsed: string | undefined,
  locale: Locale = getCurrentLocale()
): string {
  const suffix = elapsed ? ` · ${elapsed}` : '';
  if (sessionState === 'starting') {
    return bi(`正在启动 Agent${suffix}`, `Starting Agent${suffix}`, locale);
  }
  return bi(`处理中${suffix}`, `Running${suffix}`, locale);
}

/**
 * 首屏事件尚未返回时，若时间线已经通过乐观首条消息呈现内容，则绝不覆盖为灰色骨架屏。
 */
export function shouldShowTimelineSkeleton(eventsLoading: boolean, timelineLength: number): boolean {
  return eventsLoading && timelineLength === 0;
}
