import { spawn, type ChildProcess } from 'node:child_process';
import { userInfo } from 'node:os';
import { percent, resetSeconds, unavailableUsage, type AgentUsage, type AgentUsageWindow } from './agent-usage.js';

/**
 * 单次调用 `agy -p /usage --output-format json` 的超时上限：
 * 实测 agy 冷启动嵌入式 LS + 静默 OAuth + loadCodeAssist/fetchAvailableModels + /usage + 退出
 * 通常耗时 5.4s~8.5s（弱网/跨境可到 10s~14s）；原 4.5s 会几乎必现误杀超时，放宽至 18s 留足余量，
 * 同时低于前端 30s 与 CLI 25s 请求超时上限，并配合 SWR/单飞保证热读零阻塞。
 */
export const ANTIGRAVITY_USAGE_TIMEOUT_MS = 18_000;
/** 成功结果的内存新鲜期（5 分钟内直接命中缓存，不重复拉起 CLI）。 */
export const ANTIGRAVITY_CACHE_FRESH_MS = 5 * 60_000;
/** 失败/不可用结果的负缓存时间（30 秒内防重探风暴，同时避免偶发超时锁死过久）。 */
export const ANTIGRAVITY_CACHE_NEGATIVE_MS = 30_000;
/** 陈旧可用快照的 SWR 宽限期（30 分钟内立即返回旧值并后台单飞刷新）。 */
export const ANTIGRAVITY_CACHE_STALE_MS = 30 * 60_000;
/** `SIGTERM` 后升级 `SIGKILL` 清理进程组的宽限期。 */
export const ANTIGRAVITY_KILL_GRACE_MS = 400;

export type AntigravityUsageBucket = {
  id?: string;
  name?: string;
  description?: string;
  window?: string;
  remaining_fraction?: number;
  used_fraction?: number;
  remaining_percent?: number;
  used_percent?: number;
  reset_time?: string | number;
};

export type AntigravityUsageGroup = {
  name?: string;
  description?: string;
  buckets?: AntigravityUsageBucket[];
};

export type AntigravityUsagePayload = {
  status?: string;
  error?: string | { message?: string };
  response?: string;
  command?: {
    name?: string;
    data?: {
      plan?: string;
      tier?: string | { name?: string };
      description?: string;
      groups?: AntigravityUsageGroup[];
    };
  };
};

type ExecOptions = {
  timeout: number;
  maxBuffer: number;
  windowsHide: boolean;
  env: NodeJS.ProcessEnv;
  killGraceMs?: number;
};
type ExecRunner = (command: string, args: string[], options: ExecOptions) => Promise<{ stdout: string; stderr: string }>;

export interface ReadAntigravityUsageOptions {
  timeoutMs?: number;
  killGraceMs?: number;
  candidates?: string[];
  env?: NodeJS.ProcessEnv;
}

export interface GetAntigravityUsageOptions {
  reader?: () => Promise<AgentUsage>;
  now?: () => number;
  freshTtlMs?: number;
  negativeTtlMs?: number;
  staleTtlMs?: number;
}

const SOURCE = 'Antigravity CLI';
const AUTH_ERROR_RE = /unauthenticated|authentication required|authentication failed|not logged in|please log in|sign in|\b401\b/i;

function resolveRealHome(): string | undefined {
  try {
    const dir = userInfo().homedir;
    return dir?.trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * 为 `agy` 子进程构造环境变量：
 * 1) 始终复用系统账户的真实 HOME（即使当前 daemon 跑在替换了 HOME 的隔离沙箱里），
 *    避免 agy 找不到既有配置与钥匙串登录态而触发 OAuth 登录流程；
 * 2) 禁止拉起浏览器（BROWSER=true / NO_BROWSER=1），确保未登录时也绝不反复弹出登录页；
 * 3) 禁用 CLI 自动更新检查（AGY_CLI_DISABLE_AUTO_UPDATE=1），减少额外启动网络开销。
 */
export function antigravitySpawnEnv(base: NodeJS.ProcessEnv = process.env, realHome = resolveRealHome()): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...base,
    BROWSER: 'true',
    NO_BROWSER: '1',
    AGY_CLI_DISABLE_AUTO_UPDATE: '1'
  };
  if (realHome) {
    env.HOME = realHome;
    if (process.platform === 'win32') env.USERPROFILE = realHome;
  }
  return env;
}

function groupLabel(name?: string): string {
  const trimmed = name?.trim();
  if (!trimmed) return '';
  if (/^gemini\b/i.test(trimmed)) return 'Gemini';
  if (/claude/i.test(trimmed) && /gpt/i.test(trimmed)) return 'Claude / GPT';
  return trimmed;
}

function windowInfo(bucket: AntigravityUsageBucket): { label: string; rank: number } {
  const key = bucket.window?.trim().toLowerCase();
  if (key === '5h' || key === 'five_hour') return { label: '5 小时', rank: 1 };
  if (key === 'weekly' || key === '7d' || key === 'seven_day') return { label: '7 天', rank: 2 };
  const fallback = bucket.name?.trim() || bucket.window?.trim() || bucket.id?.trim() || '额度';
  return { label: fallback, rank: 3 };
}

function bucketUsedPercent(bucket: AntigravityUsageBucket): number | undefined {
  if (typeof bucket.remaining_fraction === 'number' && Number.isFinite(bucket.remaining_fraction) && bucket.remaining_fraction >= 0) {
    const remaining = Math.min(bucket.remaining_fraction, 1);
    return Math.round((1 - remaining) * 10_000) / 100;
  }
  if (typeof bucket.used_fraction === 'number' && Number.isFinite(bucket.used_fraction) && bucket.used_fraction >= 0) {
    return Math.round(Math.min(bucket.used_fraction, 1) * 10_000) / 100;
  }
  const used = percent(bucket.used_percent);
  if (used !== undefined) return Math.round(used * 100) / 100;
  const remaining = percent(bucket.remaining_percent);
  if (remaining !== undefined) return Math.round((100 - remaining) * 100) / 100;
  return undefined;
}

function parseJsonOutput(stdout: string): AntigravityUsagePayload | undefined {
  const trimmed = stdout.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed) as AntigravityUsagePayload;
  } catch {
    const lines = trimmed.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i]!.trim();
      if (!line.startsWith('{')) continue;
      try {
        return JSON.parse(line) as AntigravityUsagePayload;
      } catch {
        continue;
      }
    }
    return undefined;
  }
}

function signalProcessGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return false;
    return false;
  }
}

/**
 * 终止子进程及其整个 POSIX 进程组：
 * 1) 先向 `-pid` 发 `SIGTERM`（失败时退回 `child.kill('SIGTERM')`）；
 * 2) 若宽限期后进程组仍有残余子/孙进程，升级 `SIGKILL` 彻底兜底，杜绝孤儿 CLI 进程残留。
 */
export function terminateAntigravityProcessTree(child: ChildProcess | undefined, graceMs = ANTIGRAVITY_KILL_GRACE_MS): void {
  if (!child) return;
  const pid = child.pid;
  const isPosix = process.platform !== 'win32';

  if (isPosix && typeof pid === 'number' && pid > 0) {
    const signaledGroup = signalProcessGroup(pid, 'SIGTERM');
    if (!signaledGroup && !child.killed) {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
    }
    const forceKill = setTimeout(() => {
      const killedGroup = signalProcessGroup(pid, 'SIGKILL');
      if (!killedGroup && child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }
    }, Math.max(20, graceMs));
    forceKill.unref();

    // 若直接子进程已退出且整个进程组也无残余成员，立刻清理定时器。
    child.once('close', () => {
      if (!signalProcessGroup(pid, 0)) clearTimeout(forceKill);
    });
    return;
  }

  try { child.kill('SIGTERM'); } catch { /* ignore */ }
  const forceKill = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }
  }, Math.max(20, graceMs));
  forceKill.unref();
  child.once('close', () => clearTimeout(forceKill));
}

export function spawnAntigravity(command: string, args: string[], options: ExecOptions): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let terminated = false;
    let stdout = '';
    let stderr = '';
    let child: ChildProcess | undefined;

    const killTreeOnce = () => {
      if (terminated) return;
      terminated = true;
      terminateAntigravityProcessTree(child, options.killGraceMs ?? ANTIGRAVITY_KILL_GRACE_MS);
    };

    const finish = (err?: NodeJS.ErrnoException & { killed?: boolean; stdout?: string; stderr?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        child?.stdout?.destroy();
        child?.stderr?.destroy();
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
      } else {
        resolve({ stdout, stderr });
      }
    };

    const timer = setTimeout(() => {
      killTreeOnce();
      const err = new Error('Antigravity CLI timed out') as NodeJS.ErrnoException & { killed?: boolean };
      err.killed = true;
      err.code = 'ETIMEDOUT';
      finish(err);
    }, options.timeout);
    timer.unref();

    try {
      child = spawn(command, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        // POSIX 下放入独立进程组，超时/中止时按 `-pid` 一次性回收整棵子进程树。
        detached: process.platform !== 'win32',
        windowsHide: options.windowsHide,
        env: options.env
      });
    } catch (error) {
      finish(error as NodeJS.ErrnoException);
      return;
    }

    child.on('error', error => finish(error as NodeJS.ErrnoException));
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      if (stdout.length > options.maxBuffer) {
        killTreeOnce();
        finish(new Error('Antigravity CLI output exceeded buffer limit'));
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      // 未登录时 agy 会打印 OAuth 提示并等待 60s，命中鉴权提示后立即中止避免无谓阻塞。
      if (AUTH_ERROR_RE.test(stderr)) {
        killTreeOnce();
        finish(new Error('Authentication required'));
        return;
      }
      if (stderr.length > options.maxBuffer) stderr = stderr.slice(-options.maxBuffer);
    });
    child.on('close', code => {
      if (code === 0) finish();
      else finish(new Error(`Antigravity CLI exited with code ${code ?? 'unknown'}`));
    });
  });
}

export function normalizeAntigravityUsage(raw: AntigravityUsagePayload, checkedAt = Date.now()): AgentUsage {
  if (!raw || typeof raw !== 'object') {
    return { ...unavailableUsage('Antigravity CLI 返回了无效数据。', SOURCE), checkedAt };
  }
  if (typeof raw.status === 'string' && raw.status.toUpperCase() !== 'SUCCESS') {
    const errText = [
      typeof raw.error === 'string' ? raw.error : raw.error?.message,
      raw.response
    ].filter(Boolean).join(' ');
    if (AUTH_ERROR_RE.test(errText)) {
      return { ...unavailableUsage('Antigravity 尚未登录或登录已失效，请先运行 agy 登录。', SOURCE), checkedAt };
    }
    return { ...unavailableUsage('Antigravity CLI 未返回有效额度数据。', SOURCE), checkedAt };
  }

  const data = raw.command?.data;
  const plan = typeof data?.plan === 'string' && data.plan.trim()
    ? data.plan.trim()
    : typeof data?.tier === 'string' && data.tier.trim()
      ? data.tier.trim()
      : typeof data?.tier === 'object' && typeof data.tier?.name === 'string' && data.tier.name.trim()
        ? data.tier.name.trim()
        : undefined;

  const groups = Array.isArray(data?.groups) ? data.groups : [];
  const windows: AgentUsageWindow[] = [];
  const seenLabels = new Set<string>();

  for (const group of groups) {
    const gLabel = groupLabel(group?.name);
    const buckets = Array.isArray(group?.buckets) ? [...group.buckets] : [];
    buckets.sort((a, b) => windowInfo(a).rank - windowInfo(b).rank);
    for (const bucket of buckets) {
      const usedPercent = bucketUsedPercent(bucket);
      if (usedPercent === undefined) continue;
      const wInfo = windowInfo(bucket);
      const baseLabel = gLabel ? `${gLabel} · ${wInfo.label}` : wInfo.label;
      if (seenLabels.has(baseLabel)) continue;
      seenLabels.add(baseLabel);
      const resetsAt = resetSeconds(bucket.reset_time);
      windows.push({ label: baseLabel, usedPercent, ...(resetsAt ? { resetsAt } : {}) });
    }
  }

  if (!windows.length) {
    return { ...unavailableUsage('Antigravity 未返回可用额度窗口。', SOURCE), checkedAt };
  }
  return { status: 'available', ...(plan ? { plan } : {}), windows, source: SOURCE, checkedAt };
}

export async function readAntigravityUsage(
  runner: ExecRunner = spawnAntigravity,
  options: ReadAntigravityUsageOptions = {}
): Promise<AgentUsage> {
  const configured = process.env.AGY_PATH?.trim();
  const candidates = options.candidates?.length
    ? options.candidates
    : configured
      ? [configured]
      : ['agy', 'antigravity'];

  const env = options.env ?? antigravitySpawnEnv();
  const timeout = options.timeoutMs ?? ANTIGRAVITY_USAGE_TIMEOUT_MS;
  const killGraceMs = options.killGraceMs ?? ANTIGRAVITY_KILL_GRACE_MS;

  for (const command of candidates) {
    try {
      const { stdout } = await runner(command, ['-p', '/usage', '--output-format', 'json'], {
        timeout,
        maxBuffer: 256 * 1024,
        windowsHide: true,
        env,
        killGraceMs
      });
      const parsed = parseJsonOutput(stdout);
      if (!parsed) return unavailableUsage('Antigravity CLI 返回了无效数据。', SOURCE, { cacheTtlMs: ANTIGRAVITY_CACHE_NEGATIVE_MS });
      return normalizeAntigravityUsage(parsed);
    } catch (error) {
      const err = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string; stdout?: string; stderr?: string };
      if (err.code === 'ENOENT') continue;
      // 若 agy 已将完整 JSON 写到 stdout，仅在退出清理阶段撞上超时或非零退出码，优先恢复已拿到的有效额度数据。
      if (typeof err.stdout === 'string') {
        const parsed = parseJsonOutput(err.stdout);
        if (parsed) return normalizeAntigravityUsage(parsed);
      }
      const diagnostic = `${err.stderr ?? ''} ${err.stdout ?? ''} ${err.message ?? ''}`;
      if (AUTH_ERROR_RE.test(diagnostic)) {
        return unavailableUsage('Antigravity 尚未登录或登录已失效，请先运行 agy 登录。', SOURCE, { cacheTtlMs: ANTIGRAVITY_CACHE_NEGATIVE_MS });
      }
      if (err.killed || err.signal === 'SIGTERM' || err.code === 'ETIMEDOUT') {
        return unavailableUsage('Antigravity 额度查询超时。', SOURCE, { cacheTtlMs: ANTIGRAVITY_CACHE_NEGATIVE_MS });
      }
      return unavailableUsage('Antigravity CLI 未返回额度数据。', SOURCE, { cacheTtlMs: ANTIGRAVITY_CACHE_NEGATIVE_MS });
    }
  }

  return unavailableUsage('找不到 Antigravity CLI（agy），请确认它已安装并加入 PATH。', SOURCE, { cacheTtlMs: ANTIGRAVITY_CACHE_NEGATIVE_MS });
}

let cached: AgentUsage | undefined;
let lastAvailable: AgentUsage | undefined;
let inFlight: Promise<AgentUsage> | undefined;

export function resetAntigravityUsageCache(): void {
  cached = undefined;
  lastAvailable = undefined;
  inFlight = undefined;
}

/**
 * 读取 Antigravity 账号额度（带单飞去重 + SWR 缓存）：
 * - 成功快照 5 分钟新鲜期内直接返回；
 * - 失败/不可用快照 30 秒负缓存（并显式透传 `cacheTtlMs` 防止前端锁死 5 分钟）；
 * - 非强制刷新且存在 30 分钟内的历史可用快照时，立即返回 `stale: true` 快照并在后台单飞刷新；
 *   后台刷新偶发失败不会覆盖已有可用快照，且仍遵守负缓存退避避免频繁重试；
 * - 强制刷新（`refresh=true`）或无可用缓存时同步等待单飞任务完成。
 */
export async function getAntigravityUsage(
  refresh = false,
  options: GetAntigravityUsageOptions = {}
): Promise<AgentUsage> {
  const now = options.now ?? Date.now;
  const freshTtlMs = options.freshTtlMs ?? ANTIGRAVITY_CACHE_FRESH_MS;
  const negativeTtlMs = options.negativeTtlMs ?? ANTIGRAVITY_CACHE_NEGATIVE_MS;
  const staleTtlMs = options.staleTtlMs ?? ANTIGRAVITY_CACHE_STALE_MS;
  const reader = options.reader ?? (() => readAntigravityUsage());

  const startSingleFlight = (): Promise<AgentUsage> => {
    if (!inFlight) {
      inFlight = Promise.resolve()
        .then(() => reader())
        .then(result => {
          const normalized = result.status === 'unavailable' && result.cacheTtlMs === undefined
            ? { ...result, cacheTtlMs: negativeTtlMs }
            : result;
          cached = normalized;
          if (normalized.status === 'available') {
            lastAvailable = { ...normalized, stale: false };
          }
          return normalized;
        })
        .finally(() => {
          inFlight = undefined;
        });
    }
    return inFlight;
  };

  if (!refresh) {
    const currentNow = now();
    if (cached?.status === 'available' && currentNow - cached.checkedAt < freshTtlMs) {
      return cached;
    }

    const inNegativeBackoff = Boolean(
      cached?.status === 'unavailable' && currentNow - cached.checkedAt < negativeTtlMs
    );

    if (lastAvailable && currentNow - lastAvailable.checkedAt < staleTtlMs) {
      // 触发后台单飞刷新但不阻塞当前 HTTP 请求；若刚刚失败且仍在负缓存退避期内，暂不重复拉起 CLI。
      if (!inNegativeBackoff) {
        void startSingleFlight().catch(() => undefined);
      }
      return { ...lastAvailable, stale: true };
    }

    if (inNegativeBackoff && cached) {
      return cached;
    }
  }

  return startSingleFlight();
}
