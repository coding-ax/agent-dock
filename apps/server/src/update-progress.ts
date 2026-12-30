import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { SelfUpdatePhase, SelfUpdateProgress } from '@agent-dock/agent-dock-shared';

/** 升级日志与进度文件的固定目录（与 update.log 同目录，位于 daemon 工作目录下）。 */
export const UPDATE_DAEMON_DIR = '.agentdock/daemon';
export const UPDATE_LOG_FILE = 'update.log';
export const UPDATE_PROGRESS_FILE = 'update-progress.json';

/** 界面最多展示的日志尾部行数与字节数，避免 npm 输出撑大状态接口。 */
export const UPDATE_LOG_TAIL_LINES = 30;
export const UPDATE_LOG_TAIL_MAX_BYTES = 12 * 1024;

const PHASES: readonly SelfUpdatePhase[] = ['resolving', 'installing', 'verifying', 'restarting'];

function isPhase(value: unknown): value is SelfUpdatePhase {
  return typeof value === 'string' && (PHASES as readonly string[]).includes(value);
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** 读取并校验升级子进程写入的进度文件；损坏/缺失时返回 undefined。 */
export function readUpdateProgress(file: string): SelfUpdateProgress | undefined {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<SelfUpdateProgress>;
    if (!isPhase(parsed.phase)) return undefined;
    const startedAt = positiveNumber(parsed.startedAt);
    const updatedAt = positiveNumber(parsed.updatedAt);
    if (startedAt === undefined || updatedAt === undefined) return undefined;
    return {
      phase: parsed.phase,
      startedAt,
      updatedAt,
      ...(typeof parsed.targetVersion === 'string' && parsed.targetVersion.trim()
        ? { targetVersion: parsed.targetVersion.trim() }
        : {})
    };
  } catch {
    return undefined;
  }
}

/**
 * 升级子进程上报阶段进度。startedAt 首次写入时固定，后续只更新 phase/updatedAt，
 * 让界面上的耗时与服务端时钟一致，刷新页面也不会重置。
 */
export function writeUpdateProgress(
  file: string,
  patch: { phase: SelfUpdatePhase; targetVersion?: string; startedAt?: number; now?: number }
): SelfUpdateProgress {
  const now = patch.now ?? Date.now();
  const previous = readUpdateProgress(file);
  const state: SelfUpdateProgress = {
    phase: patch.phase,
    startedAt: previous?.startedAt ?? patch.startedAt ?? now,
    updatedAt: now,
    ...(patch.targetVersion ?? previous?.targetVersion
      ? { targetVersion: (patch.targetVersion ?? previous?.targetVersion) as string }
      : {})
  };
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  renameSync(tmp, file);
  return state;
}

/** 读取日志尾部，按行数与字节数双重截断；文件缺失时返回空串。 */
export function readUpdateLogTail(file: string): string {
  let content: string;
  try {
    content = readFileSync(file, 'utf8');
  } catch {
    return '';
  }
  if (!content.trim()) return '';
  const lines = content.split('\n');
  let tail = lines.slice(-UPDATE_LOG_TAIL_LINES).join('\n');
  if (Buffer.byteLength(tail, 'utf8') > UPDATE_LOG_TAIL_MAX_BYTES) {
    tail = tail.slice(-UPDATE_LOG_TAIL_MAX_BYTES);
    const firstBreak = tail.indexOf('\n');
    if (firstBreak >= 0) tail = tail.slice(firstBreak + 1);
  }
  return tail.trim();
}
