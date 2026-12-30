import { useSyncExternalStore } from 'react';
import type { SelfUpdatePhase, SelfUpdateStatus } from './api';
import { bi } from './i18n';

export type UpdateProgress =
  | { phase: 'pending' }
  | { phase: 'done'; version: string }
  | { phase: 'failed'; message: string };

export type SelfUpdateFailureRecord = {
  message: string;
  targetVersion?: string;
  failedAt: number;
  logTail?: string[];
  logTruncated?: boolean;
};

export type SelfUpdateWatch = {
  fromVersion: string;
  targetVersion?: string;
  /** 优先采用服务端 progress.startedAt，刷新页面后耗时不归零。 */
  startedAt: number;
  /** 最近一次从服务端拿到的真实阶段。 */
  lastPhase?: SelfUpdatePhase;
  /** 最近一次从服务端拿到的活动时间戳。 */
  lastUpdatedAt?: number;
  /** 服务重启断连窗口的连续断连起点（重连成功后立即清零）。 */
  disconnectedSince?: number;
  /** 断连期间保留最后一次拿到的脱敏日志尾部，避免重启窗口内容闪烁消失。 */
  lastLogTail?: string[];
  lastLogTruncated?: boolean;
};

export type SelfUpdateClientState = {
  starting: boolean;
  watch?: SelfUpdateWatch;
  lastFailure?: SelfUpdateFailureRecord;
};

export type UpdateBadgeState = 'none' | 'available' | 'updating';

export type ResolveUpdateProgressOptions = {
  /** 连续无法连接服务的时长（ms）；仅在 status 为空时生效，避免长耗时安装后再进入重启被误判超时。 */
  disconnectedMs?: number;
};

export type UpdateDisplayState = {
  active: boolean;
  /** 服务端明确报告的当前阶段；旧服务端或启动瞬间尚未报告时为 undefined。 */
  phase?: SelfUpdatePhase;
  /** 4 段式阶段条当前高亮索引（0=检查版本, 1=下载安装, 2=校验, 3=重启）。 */
  stepIndex: number;
  /** 当前正处于服务重启断连窗口（API 暂时不可达，正在等待恢复连接）。 */
  reconnecting: boolean;
  /** 计时起点（优先服务端 startedAt）。 */
  startedAt?: number;
  /** 已耗时（ms）。 */
  elapsedMs: number;
  /** 持续 >= 5 分钟且后台仍在安装时为 true：仅做诚实慢网提示，不误报超时失败。 */
  isSlow: boolean;
  /** 受控脱敏后的最近日志尾部；undefined 表示当前会话无日志权限或服务端未提供。 */
  logTail?: string[];
  logTruncated: boolean;
  /** 非升级态下的真实失败原因与可选日志尾部。 */
  failure?: {
    message: string;
    logTail?: string[];
    logTruncated: boolean;
    fromClient: boolean;
  };
};

export const SELF_UPDATE_QUERY_KEY = ['self-update'] as const;
export const SELF_UPDATE_REFETCH_INTERVAL_MS = 5 * 60_000;

/** 超过该耗时且后台仍在安装时，展示诚实的慢网等待提示，绝不误报失败。 */
export const SLOW_UPDATE_HINT_MS = 5 * 60_000;
/** 服务重启窗口连续失联的容忍上限；后台正常安装中不受此 5 分钟限制。 */
export const UPDATE_TIMEOUT_MS = 5 * 60_000;
/** 触发升级后等待后台进程落盘/持锁的短暂宽限窗口。 */
export const UPDATE_ENDED_GRACE_MS = 15_000;

let clientState: SelfUpdateClientState = { starting: false };
const listeners = new Set<() => void>();

function emitClientState() {
  for (const listener of listeners) listener();
}

export function subscribeSelfUpdateClientState(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getSelfUpdateClientState(): SelfUpdateClientState {
  return clientState;
}

export function setSelfUpdateStarting(starting: boolean) {
  if (clientState.starting === starting) return;
  clientState = { ...clientState, starting };
  emitClientState();
}

export function setSelfUpdateWatch(watch: SelfUpdateWatch | undefined) {
  const next: SelfUpdateClientState = { starting: clientState.starting };
  if (watch) next.watch = watch;
  if (clientState.lastFailure) next.lastFailure = clientState.lastFailure;
  clientState = next;
  emitClientState();
}

export function setSelfUpdateFailure(failure: SelfUpdateFailureRecord | undefined) {
  const next: SelfUpdateClientState = { starting: clientState.starting };
  if (clientState.watch) next.watch = clientState.watch;
  if (failure) next.lastFailure = failure;
  clientState = next;
  emitClientState();
}

export function clearSelfUpdateFailure() {
  if (!clientState.lastFailure) return;
  setSelfUpdateFailure(undefined);
}

export function resetSelfUpdateClientState() {
  clientState = { starting: false };
  emitClientState();
}

/** 从服务端状态构建或恢复 watch，复用服务端 startedAt 保证刷新页面后耗时不断档。 */
export function createSelfUpdateWatchFromStatus(
  status: SelfUpdateStatus,
  nowMs = Date.now()
): SelfUpdateWatch {
  const targetVersion = status.progress?.targetVersion ?? status.latestVersion;
  return {
    fromVersion: status.currentVersion,
    ...(targetVersion ? { targetVersion } : {}),
    startedAt: status.progress?.startedAt ?? nowMs,
    ...(status.progress?.phase ? { lastPhase: status.progress.phase } : {}),
    ...(status.progress?.updatedAt !== undefined ? { lastUpdatedAt: status.progress.updatedAt } : {}),
    ...(status.progress?.logTail !== undefined ? { lastLogTail: status.progress.logTail } : {}),
    ...(status.progress?.logTruncated !== undefined ? { lastLogTruncated: status.progress.logTruncated } : {})
  };
}

/** 结合单次 2s 轮询结果刷新 watch：连通时清零断连计时并更新阶段/日志，断连时记录断连起点并保留已有日志。 */
export function syncSelfUpdateWatchWithPoll(
  watch: SelfUpdateWatch,
  latest: SelfUpdateStatus | undefined,
  nowMs = Date.now()
): SelfUpdateWatch {
  if (!latest) {
    return {
      ...watch,
      disconnectedSince: watch.disconnectedSince ?? nowMs
    };
  }
  const targetVersion = latest.progress?.targetVersion ?? latest.latestVersion ?? watch.targetVersion;
  const lastPhase = latest.progress?.phase ?? watch.lastPhase;
  const lastUpdatedAt = latest.progress?.updatedAt ?? watch.lastUpdatedAt;
  const lastLogTail = latest.progress?.logTail !== undefined
    ? latest.progress.logTail
    : watch.lastLogTail;
  const lastLogTruncated = latest.progress?.logTruncated !== undefined
    ? latest.progress.logTruncated
    : watch.lastLogTruncated;
  return {
    fromVersion: watch.fromVersion,
    ...(targetVersion ? { targetVersion } : {}),
    startedAt: latest.progress?.startedAt ?? watch.startedAt,
    ...(lastPhase ? { lastPhase } : {}),
    ...(lastUpdatedAt !== undefined ? { lastUpdatedAt } : {}),
    ...(lastLogTail !== undefined ? { lastLogTail } : {}),
    ...(lastLogTruncated !== undefined ? { lastLogTruncated } : {})
  };
}

/** 共享客户端侧的升级启动/轮询状态，让外层「设置」入口与内部升级横幅保持同步。 */
export function useSelfUpdateClientState(): SelfUpdateClientState {
  return useSyncExternalStore(subscribeSelfUpdateClientState, getSelfUpdateClientState, getSelfUpdateClientState);
}

/** 根据服务端状态和客户端共享状态推导外层入口应展示的徽标形态。 */
export function resolveServerUpdateBadge(
  status: SelfUpdateStatus | undefined,
  client: SelfUpdateClientState
): UpdateBadgeState {
  if (client.starting || client.watch || status?.updating) return 'updating';
  if (status?.updateAvailable) return 'available';
  return 'none';
}

/**
 * 根据轮询到的服务端状态判断一次在线升级的真实终态或继续等待：
 *
 * 1. 版本号变了 -> 新服务已就绪（done）；
 * 2. 旧服务活着、不再升级且返回 lastError -> 真实安装或校验失败（failed）；
 * 3. 旧服务活着、不再升级且无 lastError -> 超过启动宽限窗则说明后台进程已结束且未完成升级（failed）；
 * 4. 服务端确认 updating=true：
 *    - 若明确报告后台进程已退出（progress.alive === false）-> 真实失败；
 *    - 只要后台进程仍存活/推进中，即便超过 5 分钟也绝不误报超时，保持 pending 并由 UI 给出慢网提示；
 * 5. 服务重启期间接口短暂不可达（status 为空）：仅当连续失联超过 UPDATE_TIMEOUT_MS 才判失联失败。
 */
export function resolveUpdateProgress(
  fromVersion: string,
  status: SelfUpdateStatus | undefined,
  elapsedMs: number,
  options?: ResolveUpdateProgressOptions
): UpdateProgress {
  if (status && status.currentVersion !== fromVersion) {
    return { phase: 'done', version: status.currentVersion };
  }
  if (status && !status.updating && status.lastError) {
    return { phase: 'failed', message: status.lastError };
  }
  if (status && !status.updating) {
    if (elapsedMs > UPDATE_ENDED_GRACE_MS) {
      return {
        phase: 'failed',
        message: bi(
          '升级进程已结束但版本未变化，请展开日志排查，或在终端执行 agent-dock status 查看服务状态',
          'The update process ended without changing the version. Expand the log to inspect, or run `agent-dock status` in your terminal.'
        )
      };
    }
    return { phase: 'pending' };
  }
  if (status && status.updating) {
    if (status.progress && status.progress.alive === false) {
      return {
        phase: 'failed',
        message: bi(
          '后台升级进程已停止响应，请展开日志查看原因，或在终端执行 agent-dock status 检查服务状态',
          'The background update process stopped responding. Expand the log to inspect, or run `agent-dock status` in your terminal.'
        )
      };
    }
    return { phase: 'pending' };
  }
  const disconnectedMs = options?.disconnectedMs ?? elapsedMs;
  if (disconnectedMs > UPDATE_TIMEOUT_MS) {
    return {
      phase: 'failed',
      message: bi(
        '服务重启后长时间未恢复连接，请在终端执行 agent-dock status 查看服务状态',
        'Service has not reconnected after restart. Run `agent-dock status` in your terminal to check status.'
      )
    };
  }
  return { phase: 'pending' };
}

/** 格式化已耗时（00:42 / 05:18 / 1:02:05），供等宽数字计时器使用。 */
export function formatUpdateElapsed(elapsedMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1_000));
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function phaseStepIndex(phase?: SelfUpdatePhase, reconnecting = false): number {
  if (reconnecting) return 3;
  switch (phase) {
    case 'resolving': return 0;
    case 'installing': return 1;
    case 'verifying': return 2;
    case 'restarting': return 3;
    default: return 0;
  }
}

/** 统一推导设置页、侧边栏与快速更新弹窗共享的升级展示状态。 */
export function resolveUpdateDisplayState(
  status: SelfUpdateStatus | undefined,
  client: SelfUpdateClientState,
  nowMs = Date.now()
): UpdateDisplayState {
  const active = client.starting || Boolean(client.watch) || Boolean(status?.updating);
  const reconnecting = active && client.watch?.disconnectedSince !== undefined;
  const phase = status?.progress?.phase ?? client.watch?.lastPhase;
  const startedAt = active
    ? (status?.progress?.startedAt ?? client.watch?.startedAt ?? nowMs)
    : undefined;
  const elapsedMs = startedAt !== undefined ? Math.max(0, nowMs - startedAt) : 0;
  const isSlow = active && !reconnecting && elapsedMs >= SLOW_UPDATE_HINT_MS;
  const logTail = active
    ? (status?.progress?.logTail !== undefined ? status.progress.logTail : client.watch?.lastLogTail)
    : undefined;
  const logTruncated = active
    ? Boolean(status?.progress?.logTail !== undefined ? status.progress.logTruncated : client.watch?.lastLogTruncated)
    : false;

  let failure: UpdateDisplayState['failure'];
  if (!active) {
    if (client.lastFailure) {
      failure = {
        message: client.lastFailure.message,
        ...(client.lastFailure.logTail !== undefined
          ? { logTail: client.lastFailure.logTail }
          : status?.lastLogTail !== undefined
            ? { logTail: status.lastLogTail }
            : {}),
        logTruncated: Boolean(client.lastFailure.logTruncated ?? status?.lastLogTruncated),
        fromClient: true
      };
    } else if (status?.lastError) {
      failure = {
        message: status.lastError,
        ...(status.lastLogTail !== undefined ? { logTail: status.lastLogTail } : {}),
        logTruncated: Boolean(status.lastLogTruncated),
        fromClient: false
      };
    }
  }

  return {
    active,
    ...(phase ? { phase } : {}),
    stepIndex: phaseStepIndex(phase, reconnecting),
    reconnecting,
    ...(startedAt !== undefined ? { startedAt } : {}),
    elapsedMs,
    isSlow,
    ...(logTail !== undefined ? { logTail } : {}),
    logTruncated,
    ...(failure ? { failure } : {})
  };
}

/** 侧边栏放不下 `0.4.62-beta.20261014.1`：只留版本核心和通道名，完整版本号放进悬浮提示。 */
export function shortVersion(version: string): string {
  const match = /^(\d+\.\d+\.\d+)(?:-([a-zA-Z][\w-]*))?/.exec(version.trim());
  return match ? `${match[1]}${match[2] ? `-${match[2]}` : ''}` : version;
}
