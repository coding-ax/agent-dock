import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SelfUpdateStatus } from './api';
import {
  clearSelfUpdateFailure,
  createSelfUpdateWatchFromStatus,
  formatUpdateElapsed,
  getSelfUpdateClientState,
  resetSelfUpdateClientState,
  resolveServerUpdateBadge,
  resolveUpdateDisplayState,
  resolveUpdateProgress,
  setSelfUpdateFailure,
  setSelfUpdateStarting,
  setSelfUpdateWatch,
  shortVersion,
  SLOW_UPDATE_HINT_MS,
  subscribeSelfUpdateClientState,
  syncSelfUpdateWatchWithPoll,
  UPDATE_ENDED_GRACE_MS,
  UPDATE_TIMEOUT_MS
} from './self-update-progress';

const status = (patch: Partial<SelfUpdateStatus>): SelfUpdateStatus => ({ currentVersion: '0.4.60', distTag: 'latest', updateAvailable: true, canUpdate: true, updating: true, ...patch });

afterEach(() => {
  resetSelfUpdateClientState();
});

describe('resolveUpdateProgress', () => {
  it('keeps waiting while the server restarts or is still installing', () => {
    expect(resolveUpdateProgress('0.4.60', undefined, 10_000)).toEqual({ phase: 'pending' });
    expect(resolveUpdateProgress('0.4.60', status({}), 10_000)).toEqual({ phase: 'pending' });
  });

  it('finishes once the running version changes', () => {
    expect(resolveUpdateProgress('0.4.60', status({ currentVersion: '0.4.61', updating: false }), 30_000)).toEqual({ phase: 'done', version: '0.4.61' });
  });

  it('surfaces install failures reported by the old server', () => {
    expect(resolveUpdateProgress('0.4.60', status({ updating: false, lastError: '没有写权限' }), 5_000)).toEqual({ phase: 'failed', message: '没有写权限' });
  });

  it('gives up after the disconnect timeout when service never reconnects', () => {
    expect(resolveUpdateProgress('0.4.60', undefined, UPDATE_TIMEOUT_MS + 1).phase).toBe('failed');
  });

  it('does NOT falsely time out past 5 minutes while the server reports updating=true and alive', () => {
    const aliveSlowStatus = status({
      updating: true,
      progress: {
        phase: 'installing',
        targetVersion: '0.4.61',
        startedAt: 1_000,
        updatedAt: 1_000 + 8 * 60_000,
        alive: true,
        logTail: ['npm http fetch GET 200 https://registry.npmjs.org/@agent-dock/cli']
      }
    });
    expect(resolveUpdateProgress('0.4.60', aliveSlowStatus, 8 * 60_000)).toEqual({ phase: 'pending' });
    expect(resolveUpdateProgress('0.4.60', aliveSlowStatus, 18 * 60_000)).toEqual({ phase: 'pending' });
  });

  it('survives service restart disconnect window even after a >5m install by tracking continuous disconnectedMs', () => {
    // 已经安装 7 分钟后进入重启断连仅 20 秒：绝不能按总耗时误报超时！
    expect(resolveUpdateProgress('0.4.60', undefined, 7 * 60_000 + 20_000, { disconnectedMs: 20_000 })).toEqual({ phase: 'pending' });
    // 只有连续断连本身超过 5 分钟才报告失联失败
    expect(resolveUpdateProgress('0.4.60', undefined, 12 * 60_000, { disconnectedMs: UPDATE_TIMEOUT_MS + 1 }).phase).toBe('failed');
  });

  it('fails promptly when backend explicitly reports process not alive or update ended silently past grace window', () => {
    const deadProcess = status({
      updating: true,
      progress: {
        phase: 'installing',
        startedAt: 1_000,
        updatedAt: 2_000,
        alive: false
      }
    });
    expect(resolveUpdateProgress('0.4.60', deadProcess, 30_000).phase).toBe('failed');

    // 启动瞬间宽限期内不误判
    expect(resolveUpdateProgress('0.4.60', status({ updating: false }), 2_000)).toEqual({ phase: 'pending' });
    // 超过宽限期且不再升级、版本也没变 -> 诚实报错
    expect(resolveUpdateProgress('0.4.60', status({ updating: false }), UPDATE_ENDED_GRACE_MS + 1).phase).toBe('failed');
  });
});

describe('watch sync, elapsed formatting & display state (#224)', () => {
  it('restores server startedAt across reloads and preserves logs across restart disconnect window', () => {
    const t0 = 1_700_000_000_000;
    const initial = createSelfUpdateWatchFromStatus(status({
      latestVersion: '0.4.61',
      progress: {
        phase: 'installing',
        targetVersion: '0.4.61',
        startedAt: t0,
        updatedAt: t0 + 90_000,
        alive: true,
        logTail: ['[update] Installing 0.4.61'],
        logTruncated: false
      }
    }), t0 + 120_000);
    expect(initial.startedAt).toBe(t0);
    expect(initial.lastPhase).toBe('installing');
    expect(initial.lastLogTail).toEqual(['[update] Installing 0.4.61']);

    // 服务重启期间断连：记录 disconnectedSince 并保留最后一份脱敏日志
    const duringRestart = syncSelfUpdateWatchWithPoll(initial, undefined, t0 + 180_000);
    expect(duringRestart.disconnectedSince).toBe(t0 + 180_000);
    expect(duringRestart.lastLogTail).toEqual(['[update] Installing 0.4.61']);

    // 连续断连中不覆盖首次断连时间戳
    const stillRestarting = syncSelfUpdateWatchWithPoll(duringRestart, undefined, t0 + 185_000);
    expect(stillRestarting.disconnectedSince).toBe(t0 + 180_000);

    // 展示态推导：重启断连窗口进入 reconnecting 且步骤停在重启阶段
    const reconnectingDisplay = resolveUpdateDisplayState(undefined, { starting: false, watch: stillRestarting }, t0 + 185_000);
    expect(reconnectingDisplay.active).toBe(true);
    expect(reconnectingDisplay.reconnecting).toBe(true);
    expect(reconnectingDisplay.stepIndex).toBe(3);
    expect(reconnectingDisplay.isSlow).toBe(false);
    expect(reconnectingDisplay.logTail).toEqual(['[update] Installing 0.4.61']);

    // 慢网安装 >= 5 分钟：isSlow=true 且保持正常活跃态
    const slowDisplay = resolveUpdateDisplayState(
      status({
        progress: {
          phase: 'installing',
          startedAt: t0,
          updatedAt: t0 + SLOW_UPDATE_HINT_MS + 10_000,
          alive: true,
          logTail: ['fetching...']
        }
      }),
      { starting: false, watch: initial },
      t0 + SLOW_UPDATE_HINT_MS + 15_000
    );
    expect(slowDisplay.active).toBe(true);
    expect(slowDisplay.isSlow).toBe(true);
    expect(slowDisplay.stepIndex).toBe(1);

    // 重连回服务端：清零 disconnectedSince
    const reconnected = syncSelfUpdateWatchWithPoll(stillRestarting, status({
      progress: {
        phase: 'restarting',
        startedAt: t0,
        updatedAt: t0 + 190_000,
        alive: true,
        logTail: ['[update] Restarting...']
      }
    }), t0 + 190_000);
    expect(reconnected.disconnectedSince).toBeUndefined();
    expect(reconnected.lastPhase).toBe('restarting');
  });

  it('tracks client failure state and formats elapsed durations cleanly', () => {
    setSelfUpdateFailure({ message: '安装失败', failedAt: 100, logTail: ['err line'] });
    expect(getSelfUpdateClientState().lastFailure?.message).toBe('安装失败');
    clearSelfUpdateFailure();
    expect(getSelfUpdateClientState().lastFailure).toBeUndefined();

    expect(formatUpdateElapsed(0)).toBe('00:00');
    expect(formatUpdateElapsed(42_000)).toBe('00:42');
    expect(formatUpdateElapsed(5 * 60_000 + 8_000)).toBe('05:08');
    expect(formatUpdateElapsed(3_725_000)).toBe('1:02:05');
  });
});

describe('resolveServerUpdateBadge & shared client state', () => {
  it('resolves outer badge state across available, starting, watching, server updating and recovery', () => {
    expect(resolveServerUpdateBadge(undefined, { starting: false })).toBe('none');
    expect(resolveServerUpdateBadge(status({ updateAvailable: false, updating: false }), { starting: false })).toBe('none');
    expect(resolveServerUpdateBadge(status({ updateAvailable: true, updating: false }), { starting: false })).toBe('available');
    expect(resolveServerUpdateBadge(status({ updateAvailable: true, updating: true }), { starting: false })).toBe('updating');
    expect(resolveServerUpdateBadge(status({ updateAvailable: true, updating: false }), { starting: true })).toBe('updating');
    expect(resolveServerUpdateBadge(status({ updateAvailable: true, updating: false }), {
      starting: false,
      watch: { fromVersion: '0.4.60', targetVersion: '0.4.61', startedAt: 1 }
    })).toBe('updating');
    // 升级失败恢复后，退回有新版本；升级成功后，不再显示任何徽标。
    expect(resolveServerUpdateBadge(status({ updateAvailable: true, updating: false, lastError: 'failed' }), { starting: false })).toBe('available');
    expect(resolveServerUpdateBadge(status({ currentVersion: '0.4.61', updateAvailable: false, updating: false }), { starting: false })).toBe('none');
  });

  it('notifies subscribers when shared starting/watch state changes', () => {
    const listener = vi.fn();
    const unsub = subscribeSelfUpdateClientState(listener);
    setSelfUpdateStarting(true);
    expect(getSelfUpdateClientState().starting).toBe(true);
    setSelfUpdateWatch({ fromVersion: '0.4.60', targetVersion: '0.4.61', startedAt: 100 });
    expect(getSelfUpdateClientState().watch?.fromVersion).toBe('0.4.60');
    setSelfUpdateStarting(false);
    setSelfUpdateWatch(undefined);
    expect(getSelfUpdateClientState()).toEqual({ starting: false });
    expect(listener).toHaveBeenCalledTimes(4);
    unsub();
  });
});

describe('shortVersion', () => {
  it('keeps the core version and channel only', () => {
    expect(shortVersion('0.4.62-beta.20261014.1')).toBe('0.4.62-beta');
    expect(shortVersion('0.4.23')).toBe('0.4.23');
    expect(shortVersion('weird')).toBe('weird');
  });
});
