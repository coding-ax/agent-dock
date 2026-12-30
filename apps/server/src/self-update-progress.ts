import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { SELF_UPDATE_PHASES, type SelfUpdatePhase } from '@agent-dock/agent-dock-shared';
import { createTraceRedactor, REDACTED_VALUE } from './trace-export/redact.js';

export const UPDATE_LOG_FILENAME = 'update.log';
export const UPDATE_PROGRESS_FILENAME = 'update-progress.json';

/** 单次从 update.log 尾部读取的最大字节上限（防止异常大日志占用内存）。 */
export const UPDATE_LOG_MAX_READ_BYTES = 16 * 1024;
/** 默认返回给界面的最大尾部行数。 */
export const UPDATE_LOG_DEFAULT_LINES = 40;
/** 日志接口允许请求的最大尾部行数上限。 */
export const UPDATE_LOG_MAX_LINES = 100;
/** 单行脱敏日志最大字符数。 */
export const UPDATE_LOG_MAX_LINE_CHARS = 500;
/** 进度 JSON 文件最大读取上限。 */
const UPDATE_PROGRESS_MAX_BYTES = 16 * 1024;

export type ConfinedUpdateFilename = typeof UPDATE_LOG_FILENAME | typeof UPDATE_PROGRESS_FILENAME;

export interface PersistedUpdateProgress {
  phase: SelfUpdatePhase;
  targetVersion?: string;
  fromVersion?: string;
  pid?: number;
  startedAt: number;
  updatedAt: number;
}

export interface SanitizedUpdateLogTail {
  lines: string[];
  truncated: boolean;
  updatedAt?: number;
}

const VALID_PHASES = new Set<string>(SELF_UPDATE_PHASES);
const ALLOWED_FILENAMES = new Set<string>([UPDATE_LOG_FILENAME, UPDATE_PROGRESS_FILENAME]);

// ANSI CSI / OSC / single-char escape sequences.
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\u001b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g;
// Strip remaining control characters except \n and \t.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
// npm / .npmrc / CLI auth tokens (e.g. //registry.npmjs.org/:_authToken=..., _auth=..., --password=...)
const NPM_AUTH_RE = /((?:^|[\s/:;])(?:_authToken|_auth|authToken|npm_config__authToken|npm_config__auth)\s*[=:]\s*["']?)(?!\[REDACTED\])([^\s"'`,;}\]<>]+)/gi;
const CLI_SECRET_FLAG_RE = /(\s--?(?:token|password|passwd|secret|api-key|auth-token)(?:\s+|=))(["']?)(?!\[REDACTED\])([^\s"'`\r\n]+)\2/gi;

export function isValidSelfUpdatePhase(value: unknown): value is SelfUpdatePhase {
  return typeof value === 'string' && VALID_PHASES.has(value);
}

/**
 * 严格约束升级状态文件与日志文件路径：
 * - 仅允许白名单文件名（update.log / update-progress.json），杜绝路径穿越；
 * - 目标存在时拒绝符号链接、目录或设备文件；
 * - 校验父目录 realpath 与预期 daemonDir 一致。
 */
export function resolveConfinedUpdateFile(
  daemonDir: string,
  filename: string,
  options: { requireRegularIfExists?: boolean } = {}
): string | undefined {
  if (!ALLOWED_FILENAMES.has(filename)) return undefined;
  if (!daemonDir || /[\u0000]/.test(daemonDir)) return undefined;
  const baseDir = resolve(daemonDir);
  const target = resolve(baseDir, filename);
  if (dirname(target) !== baseDir) return undefined;

  if (options.requireRegularIfExists !== false) {
    try {
      const stat = lstatSync(target);
      if (stat.isSymbolicLink() || !stat.isFile()) return undefined;
      const realBase = realpathSync(baseDir);
      const realParent = realpathSync(dirname(target));
      if (realParent !== realBase) return undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') return undefined;
    }
  }
  return target;
}

/**
 * 脱敏升级日志与报错文本：
 * - 去除 ANSI 转义符与不可见控制字符；
 * - 复用全仓 TraceRedactor 覆盖 Bearer / Basic / Cookie / URL userinfo / ?t= / token / password / secret / JWT / 各类 API Key；
 * - 额外脱敏 npm `_authToken`、`_auth` 与命令行敏感参数。
 */
export function sanitizeUpdateLogText(text: string): string {
  if (!text) return '';
  const cleaned = text
    .replace(ANSI_ESCAPE_RE, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(CONTROL_CHARS_RE, '');
  const redactor = createTraceRedactor();
  return redactor
    .redactString(cleaned)
    .replace(NPM_AUTH_RE, `$1${REDACTED_VALUE}`)
    .replace(CLI_SECRET_FLAG_RE, `$1$2${REDACTED_VALUE}$2`);
}

export function sanitizeUpdateLogLine(line: string): string {
  const sanitized = sanitizeUpdateLogText(line).replace(/\n+/g, ' ').trim();
  if (!sanitized) return '';
  if (sanitized.length <= UPDATE_LOG_MAX_LINE_CHARS) return sanitized;
  return `${sanitized.slice(0, UPDATE_LOG_MAX_LINE_CHARS - 1)}…`;
}

/**
 * 有界读取并脱敏升级日志尾部：
 * - 仅从受限目录的 update.log 读取（拒绝符号链接与任意路径）；
 * - 最多仅读取文件末尾 maxBytes 字节，避免大文件拖垮内存；
 * - 返回最近 maxLines 条非空脱敏日志行与截断标记。
 */
export function readSanitizedUpdateLogTail(
  daemonDir: string,
  options: { maxLines?: number; maxBytes?: number } = {}
): SanitizedUpdateLogTail {
  const maxLines = Math.min(
    UPDATE_LOG_MAX_LINES,
    Math.max(1, Math.round(options.maxLines ?? UPDATE_LOG_DEFAULT_LINES))
  );
  const maxBytes = Math.min(
    UPDATE_LOG_MAX_READ_BYTES,
    Math.max(256, Math.round(options.maxBytes ?? UPDATE_LOG_MAX_READ_BYTES))
  );

  const filePath = resolveConfinedUpdateFile(daemonDir, UPDATE_LOG_FILENAME);
  if (!filePath) return { lines: [], truncated: false };

  let fd: number | undefined;
  try {
    const lstat = lstatSync(filePath);
    if (lstat.isSymbolicLink() || !lstat.isFile()) return { lines: [], truncated: false };
    fd = openSync(filePath, 'r');
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { lines: [], truncated: false };
    if (stat.size <= 0) {
      return { lines: [], truncated: false, updatedAt: Math.round(stat.mtimeMs) };
    }

    const bytesToRead = Math.min(stat.size, maxBytes);
    const offset = stat.size - bytesToRead;
    const buffer = Buffer.alloc(bytesToRead);
    const bytesRead = readSync(fd, buffer, 0, bytesToRead, offset);
    let raw = buffer.subarray(0, bytesRead).toString('utf8');
    let truncated = offset > 0;

    if (offset > 0) {
      // 丢弃从文件中间截断的首行残片，保证每行内容完整可读。
      const firstNewline = raw.indexOf('\n');
      if (firstNewline >= 0) {
        raw = raw.slice(firstNewline + 1);
      }
    }

    const sanitizedText = sanitizeUpdateLogText(raw);
    const allLines = sanitizedText
      .split('\n')
      .map(line => {
        const trimmed = line.trim();
        if (!trimmed) return '';
        return trimmed.length > UPDATE_LOG_MAX_LINE_CHARS
          ? `${trimmed.slice(0, UPDATE_LOG_MAX_LINE_CHARS - 1)}…`
          : trimmed;
      })
      .filter(Boolean);

    if (allLines.length > maxLines) {
      truncated = true;
    }
    return {
      lines: allLines.slice(-maxLines),
      truncated,
      updatedAt: Math.round(stat.mtimeMs)
    };
  } catch {
    return { lines: [], truncated: false };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export function getUpdateLogMtimeMs(daemonDir: string): number | undefined {
  const filePath = resolveConfinedUpdateFile(daemonDir, UPDATE_LOG_FILENAME);
  if (!filePath) return undefined;
  try {
    const stat = lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) return undefined;
    return stat.mtimeMs;
  } catch {
    return undefined;
  }
}

export function readUpdateProgressFile(daemonDir: string): PersistedUpdateProgress | undefined {
  const filePath = resolveConfinedUpdateFile(daemonDir, UPDATE_PROGRESS_FILENAME);
  if (!filePath) return undefined;
  try {
    const stat = lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size <= 0 || stat.size > UPDATE_PROGRESS_MAX_BYTES) {
      return undefined;
    }
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<PersistedUpdateProgress>;
    if (!parsed || typeof parsed !== 'object') return undefined;
    if (!isValidSelfUpdatePhase(parsed.phase)) return undefined;
    const startedAt = typeof parsed.startedAt === 'number' && Number.isFinite(parsed.startedAt) && parsed.startedAt > 0
      ? Math.round(parsed.startedAt)
      : undefined;
    const updatedAt = typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt) && parsed.updatedAt > 0
      ? Math.round(parsed.updatedAt)
      : startedAt;
    if (!startedAt || !updatedAt) return undefined;
    const pid = typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0
      ? parsed.pid
      : undefined;
    const targetVersion = typeof parsed.targetVersion === 'string' && parsed.targetVersion.trim()
      ? parsed.targetVersion.trim()
      : undefined;
    const fromVersion = typeof parsed.fromVersion === 'string' && parsed.fromVersion.trim()
      ? parsed.fromVersion.trim()
      : undefined;
    return {
      phase: parsed.phase,
      ...(targetVersion ? { targetVersion } : {}),
      ...(fromVersion ? { fromVersion } : {}),
      ...(pid !== undefined ? { pid } : {}),
      startedAt,
      updatedAt
    };
  } catch {
    return undefined;
  }
}

export function writeUpdateProgressFile(daemonDir: string, progress: PersistedUpdateProgress): boolean {
  const target = resolveConfinedUpdateFile(daemonDir, UPDATE_PROGRESS_FILENAME);
  if (!target) return false;
  const dir = dirname(target);
  try {
    mkdirSync(dir, { recursive: true });
    // 若已存在同名符号链接，拒绝写入覆盖。
    try {
      const existing = lstatSync(target);
      if (existing.isSymbolicLink() || !existing.isFile()) return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') return false;
    }
    const payload = `${JSON.stringify({
      phase: progress.phase,
      ...(progress.targetVersion ? { targetVersion: progress.targetVersion } : {}),
      ...(progress.fromVersion ? { fromVersion: progress.fromVersion } : {}),
      ...(progress.pid !== undefined ? { pid: progress.pid } : {}),
      startedAt: Math.round(progress.startedAt),
      updatedAt: Math.round(progress.updatedAt)
    })}\n`;
    const tempPath = join(dir, `.${UPDATE_PROGRESS_FILENAME}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
    try {
      writeFileSync(tempPath, payload, { encoding: 'utf8', mode: 0o600 });
      try { chmodSync(tempPath, 0o600); } catch { /* ignore on non-POSIX */ }
      try {
        renameSync(tempPath, target);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') {
          writeFileSync(target, payload, { encoding: 'utf8', mode: 0o600 });
          try { rmSync(tempPath, { force: true }); } catch { /* ignore */ }
        } else {
          throw error;
        }
      }
    } catch {
      try { rmSync(tempPath, { force: true }); } catch { /* ignore */ }
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function clearUpdateProgressFile(daemonDir: string): void {
  const target = resolveConfinedUpdateFile(daemonDir, UPDATE_PROGRESS_FILENAME);
  if (!target) return;
  try { rmSync(target, { force: true }); } catch { /* ignore */ }
}
