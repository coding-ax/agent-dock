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
 * 时间线骨架屏：events 还没有任何数据（React Query isPending）且没有可渲染的行时显示。
 * - 传 isPending 而不是 isLoading：离线时查询处于 paused（isLoading 为 false），用 isLoading 会把
 *   有历史的会话误显示成「从一个问题开始」的空状态；
 * - 已经通过乐观首条消息或 tasks 呈现内容时，绝不覆盖为灰色骨架屏。
 */
export function shouldShowTimelineSkeleton(eventsPending: boolean, timelineLength: number): boolean {
  return eventsPending && timelineLength === 0;
}

/** events 查询里决定「首包是否正常在途」的最小字段（React Query 结果对象可直接传入）。 */
export type EventsFirstPayloadState = {
  isPending: boolean;
  fetchStatus: 'fetching' | 'paused' | 'idle';
  failureCount: number;
};

/**
 * events 首包是否正常在途：第一次请求正在飞，且还没失败过。
 *
 * 只有这段窗口里，tasks 才让位给骨架屏：tasks 通常只比 events 早到几百毫秒，等这一下，
 * 换来的是首帧直接呈现完整历史。
 * - 首次请求失败、进入重试（failureCount > 0，默认 1s/2s/4s 退避）时，完整历史一时到不了，
 *   立即放行 tasks，先展示已知消息，不再让骨架屏挂上好几秒；
 * - 离线暂停（fetchStatus = 'paused'）时同样放行；没有 tasks 缓存时仍显示骨架屏，而不是空状态；
 * - 重试耗尽（status = 'error'）后 isPending 已为 false，也会放行。
 */
export function shouldHoldTasksForEvents(events: EventsFirstPayloadState): boolean {
  return events.isPending && events.fetchStatus === 'fetching' && events.failureCount === 0;
}

/**
 * 进入会话时，events 首包正常在途期间（见 shouldHoldTasksForEvents），不让 tasks 单独补出用户行。
 *
 * tasks 接口小，几乎总比 events 先回来。只用 tasks 渲染，会先出现一列孤零零的「已发送消息」；
 * 等 events 解析、渲染完（长会话主线程要卡上百毫秒），再整段换成完整对话并跳到底部。
 * 这就是「先卡一下、出现发送的消息、再突然滚到底」。
 * 首包在途时保持骨架屏，历史到齐后的首帧直接就是完整对话，并且停在底部。
 * 乐观消息不受影响：新建会话的首条消息照常立即出现，因为 DraftComposer 会把 events 预置为 []，
 * 所以根本不会进入这个窗口。
 * 已知限制：如果窗口期内乐观消息已被标成 settled，它要等首包到达才重新出现。settled 只来自 SSE
 * （SSE 要等 events 成功后才开）或 send 响应直接返回非 queued，目前窗口期内走不到。
 */
export function timelineTasksForRender<T>(holdTasks: boolean, tasks: T[] | undefined): T[] | undefined {
  return holdTasks ? undefined : tasks;
}
