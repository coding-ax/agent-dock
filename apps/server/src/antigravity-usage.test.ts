import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ANTIGRAVITY_CACHE_FRESH_MS,
  ANTIGRAVITY_CACHE_NEGATIVE_MS,
  ANTIGRAVITY_USAGE_TIMEOUT_MS,
  antigravitySpawnEnv,
  getAntigravityUsage,
  normalizeAntigravityUsage,
  readAntigravityUsage,
  resetAntigravityUsageCache,
  spawnAntigravity
} from './antigravity-usage.js';

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

async function waitForPidDead(pid: number, maxWaitMs = 2_000): Promise<boolean> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return !isProcessAlive(pid);
}

afterEach(() => {
  resetAntigravityUsageCache();
});

describe('Antigravity 账号额度', () => {
  it('归一化多模型组额度，按 5 小时 -> 7 天排序并计算已用百分比与重置时间', () => {
    const usage = normalizeAntigravityUsage({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          tier: { name: 'Google AI Ultra' },
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.96, reset_time: '2026-11-30T05:17:44Z' },
                { id: 'gemini-5h', window: '5h', remaining_fraction: 0.985, reset_time: '2026-11-23T20:17:44Z' }
              ]
            },
            {
              name: 'Claude and GPT models',
              buckets: [
                { id: '3p-weekly', window: 'weekly', remaining_fraction: 1, reset_time: '2026-11-30T15:49:06Z' },
                { id: '3p-5h', window: '5h', remaining_fraction: 0.25, reset_time: '2026-11-23T20:49:06Z' }
              ]
            }
          ]
        }
      }
    }, 1000);

    expect(usage).toEqual({
      status: 'available',
      plan: 'Google AI Ultra',
      source: 'Antigravity CLI',
      checkedAt: 1000,
      windows: [
        { label: 'Gemini · 5 小时', usedPercent: 1.5, resetsAt: 1795465064 },
        { label: 'Gemini · 7 天', usedPercent: 4, resetsAt: 1796015864 },
        { label: 'Claude / GPT · 5 小时', usedPercent: 75, resetsAt: 1795466946 },
        { label: 'Claude / GPT · 7 天', usedPercent: 0, resetsAt: 1796053746 }
      ]
    });
  });

  it('无有效窗口或状态非 SUCCESS 时优雅降级为 unavailable', () => {
    expect(normalizeAntigravityUsage({ status: 'SUCCESS', command: { data: { groups: [] } } }, 1).status).toBe('unavailable');
    expect(normalizeAntigravityUsage({ status: 'SUCCESS', command: { data: { groups: [{ name: 'Gemini Models', buckets: [{ remaining_fraction: -0.1 }] }] } } }, 1).status).toBe('unavailable');

    const unauth = normalizeAntigravityUsage({ status: 'ERROR', error: { message: 'UNAUTHENTICATED (code 401)' } }, 2);
    expect(unauth.status).toBe('unavailable');
    expect(unauth.reason).toContain('尚未登录');

    const authFailed = normalizeAntigravityUsage({ status: 'ERROR', error: 'authentication failed or timed out' }, 2);
    expect(authFailed.status).toBe('unavailable');
    expect(authFailed.reason).toContain('尚未登录');

    const otherErr = normalizeAntigravityUsage({ status: 'ERROR', error: 'internal error' }, 3);
    expect(otherErr.status).toBe('unavailable');
    expect(otherErr.reason).not.toContain('internal error');
  });

  it('agy 不存在时自动回退到 antigravity，并兼容前置日志行后的 JSON', async () => {
    const called: string[] = [];
    const usage = await readAntigravityUsage(async (cmd) => {
      called.push(cmd);
      if (cmd === 'agy') {
        const err = new Error('spawn agy ENOENT') as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        throw err;
      }
      return {
        stdout: 'warning: minor notice\n' + JSON.stringify({
          status: 'SUCCESS',
          command: {
            data: {
              groups: [{ name: 'Gemini Models', buckets: [{ window: '5h', remaining_fraction: 0.6 }] }]
            }
          }
        }),
        stderr: ''
      };
    });

    expect(called).toEqual(['agy', 'antigravity']);
    expect(usage.status).toBe('available');
    expect(usage.windows).toEqual([{ label: 'Gemini · 5 小时', usedPercent: 40 }]);
  });

  it('处理 CLI 缺失、超时、未登录与无效 JSON 异常', async () => {
    const missing = await readAntigravityUsage(async () => {
      const err = new Error('ENOENT') as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    });
    expect(missing.status).toBe('unavailable');
    expect(missing.reason).toContain('找不到 Antigravity CLI');

    const timedOut = await readAntigravityUsage(async () => {
      const err = new Error('timeout') as NodeJS.ErrnoException & { killed?: boolean };
      err.killed = true;
      throw err;
    });
    expect(timedOut.status).toBe('unavailable');
    expect(timedOut.reason).toContain('超时');
    expect(timedOut.cacheTtlMs).toBe(ANTIGRAVITY_CACHE_NEGATIVE_MS);

    // 若 agy 已把完整 JSON 写到 stdout，仅在退出收尾阶段触发超时，优先恢复有效额度数据而非误报超时
    const recoveredOnShutdownTimeout = await readAntigravityUsage(async () => {
      const err = new Error('timeout during shutdown') as NodeJS.ErrnoException & { killed?: boolean; stdout?: string };
      err.killed = true;
      err.code = 'ETIMEDOUT';
      err.stdout = JSON.stringify({
        status: 'SUCCESS',
        command: { data: { groups: [{ name: 'Gemini Models', buckets: [{ window: '5h', remaining_fraction: 0.72 }] }] } }
      });
      throw err;
    });
    expect(recoveredOnShutdownTimeout.status).toBe('available');
    expect(recoveredOnShutdownTimeout.windows).toEqual([{ label: 'Gemini · 5 小时', usedPercent: 28 }]);

    const unauth = await readAntigravityUsage(async () => {
      const err = new Error('Command failed') as NodeJS.ErrnoException & { stderr?: string };
      err.stderr = 'Authentication required: secret-token-123';
      throw err;
    });
    expect(unauth.status).toBe('unavailable');
    expect(unauth.reason).toContain('尚未登录');
    expect(unauth.reason).not.toContain('secret-token-123');

    const invalid = await readAntigravityUsage(async () => ({ stdout: 'not-json', stderr: '' }));
    expect(invalid.status).toBe('unavailable');
    expect(invalid.reason).toContain('无效数据');
  });

  it('沙箱替换 HOME 时仍复用系统真实 HOME、禁止拉起浏览器并禁用自动更新检查', async () => {
    const env = antigravitySpawnEnv({ HOME: '/repo/.agentdock/dev/home', PATH: '/usr/bin', BROWSER: 'open' }, '/Users/alice');
    expect(env.HOME).toBe('/Users/alice');
    expect(env.BROWSER).toBe('true');
    expect(env.NO_BROWSER).toBe('1');
    expect(env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('1');
    expect(env.PATH).toBe('/usr/bin');

    let capturedEnv: NodeJS.ProcessEnv | undefined;
    await readAntigravityUsage(async (_cmd, _args, options) => {
      capturedEnv = options.env;
      return {
        stdout: JSON.stringify({
          status: 'SUCCESS',
          command: { data: { groups: [{ name: 'Gemini Models', buckets: [{ window: '5h', remaining_fraction: 0.9 }] }] } }
        }),
        stderr: ''
      };
    });
    expect(capturedEnv?.BROWSER).toBe('true');
    expect(capturedEnv?.NO_BROWSER).toBe('1');
    expect(capturedEnv?.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('1');
    expect(capturedEnv?.HOME).toBeTruthy();
  });

  it('默认超时为 18s（覆盖 agy 5~8s+ 正常冷启动查询耗时）且负缓存为 30s', async () => {
    let capturedTimeout: number | undefined;
    await readAntigravityUsage(async (_cmd, _args, options) => {
      capturedTimeout = options.timeout;
      return {
        stdout: JSON.stringify({
          status: 'SUCCESS',
          command: { data: { groups: [{ name: 'Gemini Models', buckets: [{ window: '5h', remaining_fraction: 0.8 }] }] } }
        }),
        stderr: ''
      };
    });
    expect(ANTIGRAVITY_USAGE_TIMEOUT_MS).toBe(18_000);
    expect(ANTIGRAVITY_CACHE_NEGATIVE_MS).toBe(30_000);
    expect(capturedTimeout).toBe(18_000);
  });

  it('超时与鉴权中止均按独立进程组清理整棵子进程树（含忽略 SIGTERM 的孙进程）', async () => {
    if (process.platform === 'win32') return;
    const dir = await mkdtemp(join(tmpdir(), 'agy-pgid-test-'));
    try {
      const pidFile = join(dir, 'pids.txt');
      const hangingScript = join(dir, 'fake-agy-hang.sh');
      await writeFile(
        hangingScript,
        [
          '#!/bin/sh',
          "trap '' TERM",
          '/bin/sh -c \'trap "" TERM; sleep 30\' &',
          'GRANDCHILD=$!',
          `printf "%s %s\\n" "$$" "$GRANDCHILD" > "${pidFile}"`,
          'wait'
        ].join('\n') + '\n',
        'utf8'
      );
      await chmod(hangingScript, 0o755);

      const startedAt = Date.now();
      const usage = await readAntigravityUsage(spawnAntigravity, {
        candidates: [hangingScript],
        timeoutMs: 900,
        killGraceMs: 100
      });
      const elapsed = Date.now() - startedAt;

      expect(usage.status).toBe('unavailable');
      expect(usage.reason).toContain('超时');
      expect(elapsed).toBeLessThan(3_000);

      const rawPids = (await readFile(pidFile, 'utf8')).trim().split(/\s+/).map(Number);
      expect(rawPids).toHaveLength(2);
      const [childPid, grandchildPid] = rawPids as [number, number];
      expect(await waitForPidDead(childPid, 2_000)).toBe(true);
      expect(await waitForPidDead(grandchildPid, 2_000)).toBe(true);

      // 鉴权失败提前中止也必须清理孙进程，且不等待超时
      const authPidFile = join(dir, 'auth-pids.txt');
      const authScript = join(dir, 'fake-agy-auth.sh');
      await writeFile(
        authScript,
        [
          '#!/bin/sh',
          'sleep 30 &',
          'GRANDCHILD=$!',
          `printf "%s %s\\n" "$$" "$GRANDCHILD" > "${authPidFile}"`,
          'echo "Authentication required: please log in" >&2',
          'sleep 30'
        ].join('\n') + '\n',
        'utf8'
      );
      await chmod(authScript, 0o755);

      const authStart = Date.now();
      const authUsage = await readAntigravityUsage(spawnAntigravity, {
        candidates: [authScript],
        timeoutMs: 4_000,
        killGraceMs: 100
      });
      expect(authUsage.status).toBe('unavailable');
      expect(authUsage.reason).toContain('尚未登录');
      expect(Date.now() - authStart).toBeLessThan(2_000);

      const [authChild, authGrandchild] = (await readFile(authPidFile, 'utf8')).trim().split(/\s+/).map(Number) as [number, number];
      expect(await waitForPidDead(authChild, 2_000)).toBe(true);
      expect(await waitForPidDead(authGrandchild, 2_000)).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('支持 SWR 陈旧快照即时返回、单飞并发去重与负缓存防风暴', async () => {
    let clock = 1_000_000;
    let callCount = 0;
    let resolveBg!: (value: ReturnType<typeof normalizeAntigravityUsage>) => void;

    const makeAvailable = (used: number, at: number) => ({
      status: 'available' as const,
      source: 'Antigravity CLI',
      checkedAt: at,
      windows: [{ label: 'Gemini · 5 小时', usedPercent: used }]
    });

    const reader = vi.fn(async () => {
      callCount += 1;
      if (callCount === 1) return makeAvailable(12, clock);
      return await new Promise<ReturnType<typeof makeAvailable>>(resolve => {
        resolveBg = resolve;
      });
    });

    // 1. 冷启动：并发请求共享单飞，只调用一次 CLI
    const [firstA, firstB] = await Promise.all([
      getAntigravityUsage(false, { reader, now: () => clock }),
      getAntigravityUsage(false, { reader, now: () => clock })
    ]);
    expect(callCount).toBe(1);
    expect(firstA.status).toBe('available');
    expect(firstA.stale).toBeUndefined();
    expect(firstB).toEqual(firstA);

    // 2. 新鲜期（< 5 分钟）直接命中缓存，不拉起 CLI
    clock += ANTIGRAVITY_CACHE_FRESH_MS - 1_000;
    const freshHit = await getAntigravityUsage(false, { reader, now: () => clock });
    expect(callCount).toBe(1);
    expect(freshHit.windows[0]?.usedPercent).toBe(12);

    // 3. 超过新鲜期但在 30 分钟宽限内：立刻返回 stale=true 旧快照并后台单飞刷新
    clock += 10_000;
    const [staleA, staleB] = await Promise.all([
      getAntigravityUsage(false, { reader, now: () => clock }),
      getAntigravityUsage(false, { reader, now: () => clock })
    ]);
    expect(callCount).toBe(2);
    expect(staleA.stale).toBe(true);
    expect(staleA.windows[0]?.usedPercent).toBe(12);
    expect(staleB.stale).toBe(true);

    // 4. 后台单飞完成后，下一次读取拿到最新快照
    resolveBg(makeAvailable(35, clock + 50));
    await new Promise(resolve => setTimeout(resolve, 10));
    const refreshed = await getAntigravityUsage(false, { reader, now: () => clock + 100 });
    expect(callCount).toBe(2);
    expect(refreshed.stale).toBeUndefined();
    expect(refreshed.windows[0]?.usedPercent).toBe(35);

    // 5. 失败结果负缓存 30 秒（并透传 cacheTtlMs 防止前端锁死 5 分钟）；refresh=true 绕过缓存强制刷新
    resetAntigravityUsageCache();
    let failCount = 0;
    const failReader = vi.fn(async () => {
      failCount += 1;
      return {
        status: 'unavailable' as const,
        reason: 'Antigravity 额度查询超时。',
        source: 'Antigravity CLI',
        windows: [],
        checkedAt: clock
      };
    });

    const fail1 = await getAntigravityUsage(false, { reader: failReader, now: () => clock });
    expect(fail1.status).toBe('unavailable');
    expect(fail1.cacheTtlMs).toBe(ANTIGRAVITY_CACHE_NEGATIVE_MS);
    expect(failCount).toBe(1);

    clock += ANTIGRAVITY_CACHE_NEGATIVE_MS - 1_000;
    const failCached = await getAntigravityUsage(false, { reader: failReader, now: () => clock });
    expect(failCached.status).toBe('unavailable');
    expect(failCount).toBe(1);

    await getAntigravityUsage(true, { reader: failReader, now: () => clock });
    expect(failCount).toBe(2);
  });

  it('SWR 后台刷新偶发失败时保留陈旧可用快照，且遵守负缓存退避并在退避结束后自动恢复', async () => {
    let clock = 2_000_000;
    let mode: 'ok1' | 'fail' | 'ok2' = 'ok1';
    let calls = 0;

    const reader = vi.fn(async () => {
      calls += 1;
      if (mode === 'ok1') {
        return {
          status: 'available' as const,
          source: 'Antigravity CLI',
          checkedAt: clock,
          windows: [{ label: 'Gemini · 5 小时', usedPercent: 18 }]
        };
      }
      if (mode === 'fail') {
        return {
          status: 'unavailable' as const,
          reason: 'Antigravity 额度查询超时。',
          source: 'Antigravity CLI',
          windows: [],
          checkedAt: clock
        };
      }
      return {
        status: 'available' as const,
        source: 'Antigravity CLI',
        checkedAt: clock,
        windows: [{ label: 'Gemini · 5 小时', usedPercent: 42 }]
      };
    });

    // 1. 首次成功拿到可用快照
    const initial = await getAntigravityUsage(false, { reader, now: () => clock });
    expect(initial.status).toBe('available');
    expect(calls).toBe(1);

    // 2. 超过新鲜期触发后台 SWR 刷新，但本次后台刷新超时失败
    clock += ANTIGRAVITY_CACHE_FRESH_MS + 5_000;
    mode = 'fail';
    const stale1 = await getAntigravityUsage(false, { reader, now: () => clock });
    expect(stale1.status).toBe('available');
    expect(stale1.stale).toBe(true);
    expect(stale1.windows[0]?.usedPercent).toBe(18);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(calls).toBe(2);

    // 3. 退避期内再次读取：依然返回陈旧可用快照（不被超时错误覆盖），且不重复拉起 CLI
    clock += 10_000;
    const staleDuringBackoff = await getAntigravityUsage(false, { reader, now: () => clock });
    expect(staleDuringBackoff.status).toBe('available');
    expect(staleDuringBackoff.stale).toBe(true);
    expect(staleDuringBackoff.windows[0]?.usedPercent).toBe(18);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(calls).toBe(2);

    // 4. 负缓存退避期结束后，再次读取触发后台重探并自动恢复为最新可用快照
    clock += ANTIGRAVITY_CACHE_NEGATIVE_MS;
    mode = 'ok2';
    const staleRetry = await getAntigravityUsage(false, { reader, now: () => clock });
    expect(staleRetry.status).toBe('available');
    expect(staleRetry.stale).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(calls).toBe(3);

    const recovered = await getAntigravityUsage(false, { reader, now: () => clock + 1_000 });
    expect(recovered.status).toBe('available');
    expect(recovered.stale).toBeUndefined();
    expect(recovered.windows[0]?.usedPercent).toBe(42);
  });
});
