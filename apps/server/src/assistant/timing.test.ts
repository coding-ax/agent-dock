import { describe, expect, it } from 'vitest';
import {
  beginTaskRun,
  computeTaskWaiting,
  finishTaskRun,
  formatWaitingDurationCoarseZh,
  formatWaitingDurationZh,
  isWaitingTask,
  resolveWaitingSince
} from './timing.js';

describe('assistant task run timing', () => {
  it('accumulates only active runs and excludes review waiting time', () => {
    const task = { activeMs: 0 } as Parameters<typeof beginTaskRun>[0];
    beginTaskRun(task, '2026-01-01T00:00:00.000Z');
    finishTaskRun(task, '2026-01-01T00:02:00.000Z');
    expect(task.completedAt).toBe('2026-01-01T00:02:00.000Z');

    // 验收等了一天再返工：等待不计入 activeMs。
    beginTaskRun(task, '2026-01-02T00:00:00.000Z');
    finishTaskRun(task, '2026-01-02T00:01:00.000Z');
    expect(task.activeMs).toBe(180_000);
    expect(task.startedAt).toBe('2026-01-01T00:00:00.000Z');
  });

  it('clamps negative spans instead of producing negative elapsed time', () => {
    const task = { activeMs: 0 } as Parameters<typeof beginTaskRun>[0];
    beginTaskRun(task, '2026-01-02T00:00:00.000Z');
    finishTaskRun(task, '2026-01-01T00:00:00.000Z');
    expect(task.activeMs).toBe(0);
  });

  it('does not overwrite completion time when closing a reviewed task', () => {
    const task = { activeMs: 60_000, completedAt: '2026-01-01T00:01:00.000Z' } as Parameters<typeof beginTaskRun>[0];
    finishTaskRun(task, '2026-01-03T00:00:00.000Z');
    expect(task.completedAt).toBe('2026-01-01T00:01:00.000Z');
    expect(task.activeMs).toBe(60_000);
  });

  it('computes deterministic waitingSince, stale flags, and duration labels for needs_user and plan tasks', () => {
    const nowMs = Date.parse('2026-12-07T12:00:00.000Z');
    const createdAt = '2026-12-05T10:00:00.000Z'; // 50h ago
    const completedAt = '2026-12-06T00:00:00.000Z'; // 36h ago
    const lastStoppedAt = '2026-12-06T12:00:00.000Z'; // 24h ago
    const updatedAt = '2026-12-07T06:00:00.000Z'; // 6h ago

    expect(isWaitingTask({ state: 'running', plan: false })).toBe(false);
    expect(isWaitingTask({ state: 'closed', plan: true })).toBe(false);
    expect(isWaitingTask({ state: 'review', plan: true })).toBe(true);
    expect(isWaitingTask({ state: 'needs_user', plan: false })).toBe(true);

    // plan: completedAt ?? createdAt
    expect(resolveWaitingSince({ state: 'review', plan: true, createdAt, updatedAt })).toBe(createdAt);
    expect(resolveWaitingSince({ state: 'review', plan: true, completedAt, createdAt, updatedAt })).toBe(completedAt);
    // needs_user: completedAt ?? lastStoppedAt ?? updatedAt
    expect(resolveWaitingSince({ state: 'needs_user', plan: false, completedAt, lastStoppedAt, createdAt, updatedAt })).toBe(completedAt);
    expect(resolveWaitingSince({ state: 'needs_user', plan: false, lastStoppedAt, createdAt, updatedAt })).toBe(lastStoppedAt);
    expect(resolveWaitingSince({ state: 'needs_user', plan: false, createdAt, updatedAt })).toBe(updatedAt);

    expect(computeTaskWaiting({ state: 'running', plan: false, createdAt, updatedAt }, { nowMs, staleAfterHours: 24 })).toBeUndefined();
    expect(computeTaskWaiting({ state: 'review', plan: true, createdAt, updatedAt }, { nowMs, staleAfterHours: 24 })).toEqual({
      waitingSince: createdAt,
      waitingForMs: 50 * 3_600_000,
      stale: true
    });
    expect(computeTaskWaiting({ state: 'needs_user', plan: false, createdAt, updatedAt }, { nowMs, staleAfterHours: 24 })).toEqual({
      waitingSince: updatedAt,
      waitingForMs: 6 * 3_600_000,
      stale: false
    });

    expect(formatWaitingDurationZh(30_000)).toBe('不到 1 分钟');
    expect(formatWaitingDurationZh(45 * 60_000)).toBe('45 分钟');
    expect(formatWaitingDurationZh(5 * 3_600_000)).toBe('5 小时');
    expect(formatWaitingDurationZh(50 * 3_600_000)).toBe('2 天');
    expect(formatWaitingDurationCoarseZh(30 * 60_000)).toBe('不足 1 小时');
    expect(formatWaitingDurationCoarseZh(18 * 3_600_000)).toBe('18 小时');
    expect(formatWaitingDurationCoarseZh(50 * 3_600_000)).toBe('2 天');
  });
});
