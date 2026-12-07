import { now } from '@agent-dock/agent-dock-shared';
import type { AssistantTask } from './types.js';

type RunTiming = Pick<AssistantTask, 'activeMs' | 'completedAt' | 'runStartedAt' | 'startedAt'>;

const timestamp = (value?: string) => {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
};

/** 开始一轮执行。返工/续做会重置本轮起点，但保留第一次开工时间和已累计时长。 */
export function beginTaskRun(task: RunTiming, at: string = now()) {
  task.startedAt ??= at;
  task.runStartedAt = at;
  task.completedAt = undefined;
  task.activeMs ??= 0;
}

/**
 * 结束当前一轮执行。
 *
 * 只结算 runStartedAt 存在的那一轮：验收、等待用户拍板期间再次关闭事项时，
 * completedAt 和 activeMs 保持不变，避免把等待时间算进执行耗时。
 */
export function finishTaskRun(task: RunTiming, at: string = now()) {
  const end = timestamp(at);
  const start = timestamp(task.runStartedAt);
  if (end === undefined || start === undefined) return;
  // 服务器时间回拨或旧记录时间戳异常时不能让耗时变成负数。
  task.activeMs = Math.max(0, task.activeMs ?? 0) + Math.max(0, end - start);
  task.completedAt = at;
  task.runStartedAt = undefined;
}

export interface TaskWaitingInfo {
  waitingSince: string;
  waitingForMs: number;
  stale: boolean;
}

type WaitingFields = Pick<AssistantTask, 'state' | 'plan' | 'completedAt' | 'lastStoppedAt' | 'updatedAt' | 'createdAt'>;

/** 只有未关闭的 `needs_user` 或未开工 `plan` 便签处于「等待用户」状态。 */
export function isWaitingTask(task: Pick<AssistantTask, 'state' | 'plan'>): boolean {
  if (task.state === 'closed') return false;
  return task.state === 'needs_user' || task.plan;
}

/**
 * 计算确定性的等待起点：
 * - 未开工计划卡取 `completedAt ?? createdAt`（避免更新阶段标题等元信息把计划等待时长清零）；
 * - `needs_user` 便签取 `completedAt ?? lastStoppedAt ?? updatedAt`。
 */
export function resolveWaitingSince(task: WaitingFields): string | undefined {
  if (!isWaitingTask(task)) return undefined;
  if (task.plan) {
    return task.completedAt ?? task.createdAt;
  }
  return task.completedAt ?? task.lastStoppedAt ?? task.updatedAt;
}

/** 计算等待时长与是否超过 stale 阈值；非等待态返回 undefined。 */
export function computeTaskWaiting(
  task: WaitingFields,
  options: { nowMs?: number; staleAfterHours?: number } = {}
): TaskWaitingInfo | undefined {
  const waitingSince = resolveWaitingSince(task);
  if (!waitingSince) return undefined;
  const sinceMs = timestamp(waitingSince);
  if (sinceMs === undefined) return undefined;
  const nowMs = options.nowMs ?? Date.now();
  const waitingForMs = Math.max(0, nowMs - sinceMs);
  const staleAfterHours = options.staleAfterHours ?? 24;
  const stale = Number.isFinite(staleAfterHours) && staleAfterHours > 0
    ? waitingForMs >= staleAfterHours * 3_600_000
    : false;
  return { waitingSince, waitingForMs, stale };
}

/** 面向督办信号与 CLI 的中文等待时长文案（粗粒度，避免分钟级抖动）。 */
export function formatWaitingDurationZh(ms: number): string {
  const safe = Math.max(0, Number.isFinite(ms) ? ms : 0);
  const minutes = Math.floor(safe / 60_000);
  if (minutes < 1) return '不到 1 分钟';
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时`;
  const days = Math.floor(hours / 24);
  return `${days} 天`;
}

/** 面向主会话增量快照的粗粒度等待时长文案（小时/天级，避免每轮改写快照哈希）。 */
export function formatWaitingDurationCoarseZh(ms: number): string {
  const safe = Math.max(0, Number.isFinite(ms) ? ms : 0);
  const hours = Math.floor(safe / 3_600_000);
  if (hours < 1) return '不足 1 小时';
  if (hours < 24) return `${hours} 小时`;
  const days = Math.floor(hours / 24);
  return `${days} 天`;
}
