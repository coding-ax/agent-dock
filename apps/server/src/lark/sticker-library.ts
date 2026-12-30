import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { ConfigRepository } from '@agent-dock/agent-dock-shared';

/**
 * 飞书表情包库与已观察原生 Sticker `file_key` 归档管理（Issue #219）。
 *
 * 飞书开放平台能力边界（已按官方 API 与 `@larksuiteoapi/node-sdk` 核实）：
 * 1. 开放平台支持以 `msg_type: "sticker"` + `{ file_key }` 发送/回复原生表情包，
 *    但不提供上传自定义原生 sticker、列出机器人表情包库或读取用户个人表情收藏的 OpenAPI；
 *    `GET /open-apis/im/v1/messages/:id/resources/:key` 亦明确不支持下载表情包原图。
 * 2. 因此本模块采取双层架构：
 *    - 本地表情包库（GIF / PNG / WebP）：扫描受控目录、校验魔数与体积、按 SHA-256 去重并缓存上传后的 `image_key`，
 *      通过既有图片上传与发送链路出站；
 *    - 原生表情包归档（opt-in）：从标准机器人入站 `sticker` 消息中可选归档已观察到的 `file_key`，
 *      供后续通过 `msg_type: "sticker"` 原生重发。
 */

export type LocalStickerFormat = 'gif' | 'png' | 'webp';

export interface LocalStickerAsset {
  id: string;
  source: 'local';
  label: string;
  fileName: string;
  relativePath: string;
  absolutePath: string;
  format: LocalStickerFormat;
  mimeType: string;
  bytes: number;
  sha256: string;
  tags: string[];
  mood?: string;
  intent?: string;
  duplicatePaths?: string[];
}

export interface ObservedNativeStickerAsset {
  id: string;
  source: 'native';
  fileKey: string;
  label: string;
  tags: string[];
  firstSeenAt: string;
  lastSeenAt: string;
  seenCount: number;
  lastChatId?: string;
  lastMessageId?: string;
  stickerId?: string;
  stickerSetId?: string;
}

export type LarkStickerAsset = LocalStickerAsset | ObservedNativeStickerAsset;

export interface StickerScanWarning {
  path: string;
  code: 'SYMLINK_OUTSIDE_ROOT' | 'EMPTY_FILE' | 'TOO_LARGE' | 'UNSUPPORTED_FORMAT' | 'INVALID_MANIFEST' | 'READ_ERROR' | 'SCAN_LIMIT_REACHED';
  message: string;
}

export interface LocalStickerScanResult {
  directory: string;
  items: LocalStickerAsset[];
  warnings: StickerScanWarning[];
  dedupedCount: number;
}

export interface CachedStickerImageKey {
  imageKey: string;
  uploadedAt: string;
  bytes: number;
  format: LocalStickerFormat;
}

export const MAX_LOCAL_STICKER_SCAN_FILES = 500;
export const MAX_LOCAL_STICKER_SCAN_DEPTH = 2;
export const MAX_OBSERVED_NATIVE_STICKERS = 200;
export const MAX_CACHED_STICKER_UPLOADS = 500;

export const larkStickerArchiveKey = (appId: string) => `lark.sticker_archive:${appId}`;
export const larkStickerUploadCacheKey = (appId: string) => `lark.sticker_upload_cache:${appId}`;

const startsWithBytes = (bytes: Uint8Array, signature: number[], offset = 0): boolean => {
  if (bytes.byteLength < offset + signature.length) return false;
  for (let i = 0; i < signature.length; i += 1) {
    if (bytes[offset + i] !== signature[i]) return false;
  }
  return true;
};

const matchesAscii = (bytes: Uint8Array, text: string, offset = 0): boolean => {
  if (bytes.byteLength < offset + text.length) return false;
  for (let i = 0; i < text.length; i += 1) {
    if (bytes[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
};

/** 严格按文件头魔数识别本地表情包支持格式（GIF / PNG / WebP），拒绝伪装扩展名的 HTML / 文本 / 可执行文件。 */
export function detectStickerImageMagic(bytes: Uint8Array): { format: LocalStickerFormat; mimeType: string } | undefined {
  if (matchesAscii(bytes, 'GIF87a') || matchesAscii(bytes, 'GIF89a')) {
    return { format: 'gif', mimeType: 'image/gif' };
  }
  if (startsWithBytes(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return { format: 'png', mimeType: 'image/png' };
  }
  if (bytes.byteLength >= 12 && matchesAscii(bytes, 'RIFF', 0) && matchesAscii(bytes, 'WEBP', 8)) {
    return { format: 'webp', mimeType: 'image/webp' };
  }
  return undefined;
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function isPathInsideDir(rootDir: string, candidatePath: string): boolean {
  const normalizedRoot = resolve(rootDir);
  const normalizedCandidate = resolve(candidatePath);
  if (normalizedCandidate === normalizedRoot) return true;
  const rel = relative(normalizedRoot, normalizedCandidate);
  return Boolean(rel && !rel.startsWith('..') && !isAbsolute(rel) && rel !== '..');
}

export function isValidLarkStickerFileKey(value: string | undefined): boolean {
  const trimmed = value?.trim();
  if (!trimmed || trimmed.length < 4 || trimmed.length > 200) return false;
  return /^[A-Za-z0-9._-]+$/.test(trimmed) && !trimmed.includes('..');
}

export class StickerLibraryError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly statusCode = 400
  ) {
    super(message);
    this.name = 'StickerLibraryError';
  }
}

/**
 * 解析本地表情包目录并确保安全边界：
 * - 相对路径必须依赖机器人工作区 `workspace` 解析，且禁止通过 `..` 逃逸工作区；
 * - 目标必须真实存在且为目录，返回 `realpath` 作为后续防符号链接逃逸的锚点。
 */
export async function resolveStickerDirectory(
  stickerDir: string | undefined,
  workspace?: string
): Promise<string | undefined> {
  const raw = stickerDir?.trim();
  if (!raw) return undefined;
  if (raw.includes('\0') || /[\r\n]/.test(raw)) {
    throw new StickerLibraryError('INVALID_STICKER_DIR', '表情包目录路径包含非法控制字符。', 400);
  }
  let resolvedPath: string;
  if (isAbsolute(raw)) {
    resolvedPath = resolve(raw);
  } else {
    const base = workspace?.trim();
    if (!base) {
      throw new StickerLibraryError('STICKER_DIR_WORKSPACE_REQUIRED', '相对表情包目录需要先配置机器人工作区（workspace），或改为填写绝对路径。', 400);
    }
    const resolvedBase = resolve(base);
    resolvedPath = resolve(resolvedBase, raw);
    if (!isPathInsideDir(resolvedBase, resolvedPath)) {
      throw new StickerLibraryError('STICKER_DIR_OUT_OF_WORKSPACE', '相对表情包目录不能越出机器人工作区范围。', 400);
    }
  }
  let info;
  try {
    info = await stat(resolvedPath);
  } catch {
    throw new StickerLibraryError('STICKER_DIR_NOT_FOUND', `本地表情包目录不存在或无法访问：${raw}`, 404);
  }
  if (!info.isDirectory()) {
    throw new StickerLibraryError('INVALID_STICKER_DIR', `表情包路径不是目录：${raw}`, 400);
  }
  const realDir = await realpath(resolvedPath);
  if (!isAbsolute(raw) && workspace?.trim()) {
    const realBase = await realpath(resolve(workspace.trim())).catch(() => resolve(workspace.trim()));
    if (!isPathInsideDir(realBase, realDir)) {
      throw new StickerLibraryError('STICKER_DIR_OUT_OF_WORKSPACE', '相对表情包目录指向了工作区之外的目标。', 400);
    }
  }
  return realDir;
}

interface ManifestStickerEntry {
  file: string;
  id?: string;
  label?: string;
  tags?: string[];
  mood?: string;
  intent?: string;
}

const MANIFEST_FILENAMES = ['stickers.json', 'manifest.json'] as const;
const CANDIDATE_EXTENSIONS = new Set(['.gif', '.png', '.webp']);

function normalizeTagList(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of values) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function deriveTagsFromPath(relativePath: string): string[] {
  const parts = relativePath.split(/[\\/]/).filter(Boolean);
  const seen = new Set<string>();
  const tags: string[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const segment = i === parts.length - 1 ? parts[i]!.replace(/\.[^.]+$/, '') : parts[i]!;
    for (const token of segment.split(/[\s_\-.+]+/).map(t => t.trim()).filter(Boolean)) {
      const key = token.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      tags.push(token);
    }
  }
  return tags;
}

async function readManifestEntries(
  realDir: string,
  warnings: StickerScanWarning[]
): Promise<Map<string, ManifestStickerEntry>> {
  const byRelPath = new Map<string, ManifestStickerEntry>();
  for (const fileName of MANIFEST_FILENAMES) {
    const candidate = join(realDir, fileName);
    let rawText: string;
    try {
      const info = await lstat(candidate);
      if (!info.isFile()) continue;
      rawText = await readFile(candidate, 'utf8');
    } catch {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch (error) {
      warnings.push({
        path: fileName,
        code: 'INVALID_MANIFEST',
        message: `无法解析 ${fileName}：${error instanceof Error ? error.message : String(error)}`
      });
      continue;
    }

    const rawList: Array<Record<string, unknown>> = [];
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (item && typeof item === 'object' && !Array.isArray(item)) rawList.push(item as Record<string, unknown>);
      }
    } else if (parsed && typeof parsed === 'object') {
      const record = parsed as Record<string, unknown>;
      if (Array.isArray(record.stickers)) {
        for (const item of record.stickers) {
          if (item && typeof item === 'object' && !Array.isArray(item)) rawList.push(item as Record<string, unknown>);
        }
      } else {
        // 允许 { "celebrate.gif": { label, tags, ... } } 映射写法
        for (const [key, value] of Object.entries(record)) {
          if (value && typeof value === 'object' && !Array.isArray(value)) {
            rawList.push({ file: key, ...(value as Record<string, unknown>) });
          }
        }
      }
    }

    for (const item of rawList) {
      const file = String(item.file ?? item.path ?? '').trim().replaceAll('\\', '/').replace(/^\.\//, '');
      if (!file || file.includes('..') || isAbsolute(file)) continue;
      const entry: ManifestStickerEntry = {
        file,
        ...(typeof item.id === 'string' && item.id.trim() ? { id: item.id.trim() } : {}),
        ...(typeof item.label === 'string' && item.label.trim() ? { label: item.label.trim() } : {}),
        ...(item.tags !== undefined ? { tags: normalizeTagList(item.tags) } : {}),
        ...(typeof item.mood === 'string' && item.mood.trim() ? { mood: item.mood.trim() } : {}),
        ...(typeof item.intent === 'string' && item.intent.trim() ? { intent: item.intent.trim() } : {})
      };
      byRelPath.set(file.toLowerCase(), entry);
    }
    break;
  }
  return byRelPath;
}

/**
 * 扫描本地表情包目录：
 * - 校验真实路径边界（防符号链接越界）；
 * - 校验体积上限与文件头魔数（仅放行真实 GIF / PNG / WebP）；
 * - 按 SHA-256 哈希自动去重并合并元数据标签。
 */
export async function scanLocalStickerDirectory(
  realDir: string,
  options: { maxBytes: number }
): Promise<LocalStickerScanResult> {
  const warnings: StickerScanWarning[] = [];
  const manifest = await readManifestEntries(realDir, warnings);
  const byHash = new Map<string, LocalStickerAsset>();
  const hasManifestByHash = new Map<string, boolean>();
  let scannedCount = 0;
  let dedupedCount = 0;
  let limitReached = false;

  const walk = async (currentDir: string, depth: number): Promise<void> => {
    if (limitReached) return;
    let entries;
    try {
      entries = await readdir(currentDir, { withFileTypes: true });
    } catch (error) {
      warnings.push({
        path: relative(realDir, currentDir) || '.',
        code: 'READ_ERROR',
        message: `无法读取目录：${error instanceof Error ? error.message : String(error)}`
      });
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (limitReached) return;
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      if (depth === 0 && (MANIFEST_FILENAMES as readonly string[]).includes(entry.name.toLowerCase())) continue;

      const fullPath = join(currentDir, entry.name);
      const relPath = relative(realDir, fullPath).split(sep).join('/');

      let targetRealPath: string;
      let targetStat;
      try {
        targetRealPath = await realpath(fullPath);
        if (!isPathInsideDir(realDir, targetRealPath)) {
          warnings.push({
            path: relPath,
            code: 'SYMLINK_OUTSIDE_ROOT',
            message: `已跳过指向表情包目录外部的符号链接：${relPath}`
          });
          continue;
        }
        targetStat = await stat(targetRealPath);
      } catch (error) {
        warnings.push({
          path: relPath,
          code: 'READ_ERROR',
          message: `无法访问文件 ${relPath}：${error instanceof Error ? error.message : String(error)}`
        });
        continue;
      }

      if (targetStat.isDirectory()) {
        if (depth < MAX_LOCAL_STICKER_SCAN_DEPTH) {
          await walk(targetRealPath, depth + 1);
        }
        continue;
      }
      if (!targetStat.isFile()) continue;

      const ext = extname(entry.name).toLowerCase();
      if (!CANDIDATE_EXTENSIONS.has(ext)) continue;

      if (scannedCount >= MAX_LOCAL_STICKER_SCAN_FILES) {
        limitReached = true;
        warnings.push({
          path: relPath,
          code: 'SCAN_LIMIT_REACHED',
          message: `表情包目录文件数超过单次扫描上限（${MAX_LOCAL_STICKER_SCAN_FILES}），已截断。`
        });
        return;
      }
      scannedCount += 1;

      if (targetStat.size === 0) {
        warnings.push({ path: relPath, code: 'EMPTY_FILE', message: `已跳过空文件：${relPath}` });
        continue;
      }
      if (targetStat.size > options.maxBytes) {
        warnings.push({
          path: relPath,
          code: 'TOO_LARGE',
          message: `已跳过超过体积上限（${(options.maxBytes / (1024 * 1024)).toFixed(1)} MB）的表情包：${relPath}`
        });
        continue;
      }

      let bytes: Uint8Array;
      try {
        bytes = new Uint8Array(await readFile(targetRealPath));
      } catch (error) {
        warnings.push({
          path: relPath,
          code: 'READ_ERROR',
          message: `读取文件失败 ${relPath}：${error instanceof Error ? error.message : String(error)}`
        });
        continue;
      }

      const detected = detectStickerImageMagic(bytes);
      if (!detected) {
        warnings.push({
          path: relPath,
          code: 'UNSUPPORTED_FORMAT',
          message: `已跳过非有效 GIF / PNG / WebP 图像内容：${relPath}`
        });
        continue;
      }

      const hash = sha256Hex(bytes);
      const meta = manifest.get(relPath.toLowerCase()) ?? manifest.get(entry.name.toLowerCase());
      const derivedTags = deriveTagsFromPath(relPath);
      const mergedTags = normalizeTagList([
        ...(meta?.tags ?? []),
        ...(meta?.mood ? [meta.mood] : []),
        ...(meta?.intent ? [meta.intent] : []),
        ...derivedTags
      ]);

      const existing = byHash.get(hash);
      if (existing) {
        dedupedCount += 1;
        const existingHasManifest = hasManifestByHash.get(hash) === true;
        const shouldPromote = Boolean(meta && !existingHasManifest)
          || (!meta && !existingHasManifest && relPath.length < existing.relativePath.length);
        if (shouldPromote) {
          const prevRelPath = existing.relativePath;
          const stem = basename(entry.name, ext);
          existing.id = meta?.id ?? `local:${hash.slice(0, 12)}`;
          existing.label = meta?.label ?? stem;
          existing.fileName = entry.name;
          existing.relativePath = relPath;
          existing.absolutePath = targetRealPath;
          existing.tags = normalizeTagList([...mergedTags, ...existing.tags]);
          existing.duplicatePaths = [...(existing.duplicatePaths ?? []), prevRelPath];
          if (meta?.mood) existing.mood = meta.mood;
          if (meta?.intent) existing.intent = meta.intent;
          if (meta) hasManifestByHash.set(hash, true);
        } else {
          existing.tags = normalizeTagList([...existing.tags, ...mergedTags]);
          existing.duplicatePaths = [...(existing.duplicatePaths ?? []), relPath];
          if (!existing.mood && meta?.mood) existing.mood = meta.mood;
          if (!existing.intent && meta?.intent) existing.intent = meta.intent;
        }
        continue;
      }

      const stem = basename(entry.name, ext);
      const id = meta?.id ?? `local:${hash.slice(0, 12)}`;
      if (meta) hasManifestByHash.set(hash, true);
      byHash.set(hash, {
        id,
        source: 'local',
        label: meta?.label ?? stem,
        fileName: entry.name,
        relativePath: relPath,
        absolutePath: targetRealPath,
        format: detected.format,
        mimeType: detected.mimeType,
        bytes: bytes.byteLength,
        sha256: hash,
        tags: mergedTags,
        ...(meta?.mood ? { mood: meta.mood } : {}),
        ...(meta?.intent ? { intent: meta.intent } : {})
      });
    }
  };

  await walk(realDir, 0);
  const items = [...byHash.values()].sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  return { directory: realDir, items, warnings, dedupedCount };
}

/** 读取并再次校验本地表情包字节（发送前强校验，避免扫描后文件被篡改或替换）。 */
export async function readValidatedLocalStickerBytes(
  asset: LocalStickerAsset,
  realDir: string,
  maxBytes: number
): Promise<{ bytes: Uint8Array; sha256: string; format: LocalStickerFormat; mimeType: string; fileName: string }> {
  let realFile: string;
  try {
    realFile = await realpath(asset.absolutePath);
  } catch {
    throw new StickerLibraryError('STICKER_FILE_NOT_FOUND', `本地表情包文件已不存在：${asset.relativePath}`, 404);
  }
  if (!isPathInsideDir(realDir, realFile)) {
    throw new StickerLibraryError('STICKER_PATH_OUT_OF_SCOPE', `拒绝读取超出表情包目录范围的文件：${asset.relativePath}`, 403);
  }
  const info = await stat(realFile).catch(() => undefined);
  if (!info?.isFile()) {
    throw new StickerLibraryError('STICKER_FILE_NOT_FOUND', `目标不是常规文件：${asset.relativePath}`, 404);
  }
  if (info.size === 0) {
    throw new StickerLibraryError('INVALID_STICKER_ASSET', `表情包文件为空：${asset.relativePath}`, 400);
  }
  if (info.size > maxBytes) {
    throw new StickerLibraryError(
      'STICKER_TOO_LARGE',
      `表情包体积超出上限（${(info.size / (1024 * 1024)).toFixed(2)} MB > ${(maxBytes / (1024 * 1024)).toFixed(1)} MB）：${asset.relativePath}`,
      413
    );
  }
  const bytes = new Uint8Array(await readFile(realFile));
  const detected = detectStickerImageMagic(bytes);
  if (!detected) {
    throw new StickerLibraryError('INVALID_STICKER_ASSET', `文件内容不是合法的 GIF / PNG / WebP 表情包：${asset.relativePath}`, 400);
  }
  return {
    bytes,
    sha256: sha256Hex(bytes),
    format: detected.format,
    mimeType: detected.mimeType,
    fileName: asset.fileName
  };
}

/** 读取已归档的飞书原生 `sticker` `file_key` 列表。 */
export async function readObservedLarkStickers(
  configs: ConfigRepository | undefined,
  appId: string
): Promise<ObservedNativeStickerAsset[]> {
  if (!configs || !appId.trim()) return [];
  const raw = await configs.get(larkStickerArchiveKey(appId.trim())).catch(() => undefined);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: ObservedNativeStickerAsset[] = [];
    const seen = new Set<string>();
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const record = item as Record<string, unknown>;
      const fileKey = String(record.fileKey ?? '').trim();
      if (!isValidLarkStickerFileKey(fileKey) || seen.has(fileKey)) continue;
      seen.add(fileKey);
      const firstSeenAt = typeof record.firstSeenAt === 'string' && record.firstSeenAt ? record.firstSeenAt : new Date(0).toISOString();
      const lastSeenAt = typeof record.lastSeenAt === 'string' && record.lastSeenAt ? record.lastSeenAt : firstSeenAt;
      const seenCount = Number.isInteger(record.seenCount) && Number(record.seenCount) > 0 ? Number(record.seenCount) : 1;
      const label = typeof record.label === 'string' && record.label.trim() ? record.label.trim() : `原生表情包 ${fileKey.slice(0, 12)}`;
      out.push({
        id: `native:${fileKey}`,
        source: 'native',
        fileKey,
        label,
        tags: normalizeTagList(record.tags),
        firstSeenAt,
        lastSeenAt,
        seenCount,
        ...(typeof record.lastChatId === 'string' && record.lastChatId.trim() ? { lastChatId: record.lastChatId.trim() } : {}),
        ...(typeof record.lastMessageId === 'string' && record.lastMessageId.trim() ? { lastMessageId: record.lastMessageId.trim() } : {}),
        ...(typeof record.stickerId === 'string' && record.stickerId.trim() ? { stickerId: record.stickerId.trim() } : {}),
        ...(typeof record.stickerSetId === 'string' && record.stickerSetId.trim() ? { stickerSetId: record.stickerSetId.trim() } : {})
      });
    }
    return out;
  } catch {
    return [];
  }
}

export interface ArchiveObservedStickerInput {
  fileKey: string;
  chatId?: string;
  messageId?: string;
  stickerId?: string;
  stickerSetId?: string;
  label?: string;
  tags?: string[];
  nowIso?: string;
}

/** 将入站消息中观察到的飞书原生 `sticker` `file_key` 幂等归档（按 LRU 上限裁剪）。 */
export async function archiveObservedLarkSticker(
  configs: ConfigRepository | undefined,
  appId: string,
  input: ArchiveObservedStickerInput
): Promise<ObservedNativeStickerAsset | undefined> {
  if (!configs || !appId.trim()) return undefined;
  const fileKey = input.fileKey?.trim();
  if (!isValidLarkStickerFileKey(fileKey)) return undefined;
  const key = larkStickerArchiveKey(appId.trim());
  const timestamp = input.nowIso ?? new Date().toISOString();

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const raw = await configs.get(key);
    const current = await readObservedLarkStickers(configs, appId);
    const existingIndex = current.findIndex(item => item.fileKey === fileKey);
    const existing = existingIndex >= 0 ? current[existingIndex] : undefined;
    const mergedTags = normalizeTagList([
      ...(existing?.tags ?? []),
      ...(input.tags ?? []),
      'native',
      'sticker'
    ]);
    const updated: ObservedNativeStickerAsset = {
      id: `native:${fileKey}`,
      source: 'native',
      fileKey,
      label: input.label?.trim() || existing?.label || `原生表情包 ${fileKey.slice(0, 12)}`,
      tags: mergedTags,
      firstSeenAt: existing?.firstSeenAt ?? timestamp,
      lastSeenAt: timestamp,
      seenCount: (existing?.seenCount ?? 0) + 1,
      ...(input.chatId?.trim() ? { lastChatId: input.chatId.trim() } : existing?.lastChatId ? { lastChatId: existing.lastChatId } : {}),
      ...(input.messageId?.trim() ? { lastMessageId: input.messageId.trim() } : existing?.lastMessageId ? { lastMessageId: existing.lastMessageId } : {}),
      ...(input.stickerId?.trim() ? { stickerId: input.stickerId.trim() } : existing?.stickerId ? { stickerId: existing.stickerId } : {}),
      ...(input.stickerSetId?.trim() ? { stickerSetId: input.stickerSetId.trim() } : existing?.stickerSetId ? { stickerSetId: existing.stickerSetId } : {})
    };

    const next = [updated, ...current.filter(item => item.fileKey !== fileKey)]
      .slice(0, MAX_OBSERVED_NATIVE_STICKERS);
    const serialized = JSON.stringify(next);
    if (configs.compareAndSet) {
      if (await configs.compareAndSet(key, raw, serialized)) return updated;
      continue;
    }
    await configs.set(key, serialized);
    return updated;
  }
  return undefined;
}

type UploadCacheStore = Record<string, CachedStickerImageKey>;

async function readUploadCacheStore(configs: ConfigRepository | undefined, appId: string): Promise<{ raw: string | undefined; store: UploadCacheStore }> {
  if (!configs || !appId.trim()) return { raw: undefined, store: {} };
  const raw = await configs.get(larkStickerUploadCacheKey(appId.trim())).catch(() => undefined);
  if (!raw) return { raw, store: {} };
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { raw, store: {} };
    return { raw, store: parsed as UploadCacheStore };
  } catch {
    return { raw, store: {} };
  }
}

export async function getCachedStickerImageKey(
  configs: ConfigRepository | undefined,
  appId: string,
  sha256: string
): Promise<CachedStickerImageKey | undefined> {
  const { store } = await readUploadCacheStore(configs, appId);
  const entry = store[sha256];
  return entry && typeof entry.imageKey === 'string' && entry.imageKey.trim() ? entry : undefined;
}

export async function saveCachedStickerImageKey(
  configs: ConfigRepository | undefined,
  appId: string,
  sha256: string,
  entry: CachedStickerImageKey
): Promise<void> {
  if (!configs || !appId.trim() || !sha256) return;
  const key = larkStickerUploadCacheKey(appId.trim());
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const { raw, store } = await readUploadCacheStore(configs, appId);
    const entries = Object.entries({ ...store, [sha256]: entry })
      .sort((a, b) => String(b[1].uploadedAt ?? '').localeCompare(String(a[1].uploadedAt ?? '')))
      .slice(0, MAX_CACHED_STICKER_UPLOADS);
    const serialized = JSON.stringify(Object.fromEntries(entries));
    if (configs.compareAndSet) {
      if (await configs.compareAndSet(key, raw, serialized)) return;
      continue;
    }
    await configs.set(key, serialized);
    return;
  }
}

export async function deleteCachedStickerImageKey(
  configs: ConfigRepository | undefined,
  appId: string,
  sha256: string
): Promise<void> {
  if (!configs || !appId.trim() || !sha256) return;
  const key = larkStickerUploadCacheKey(appId.trim());
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const { raw, store } = await readUploadCacheStore(configs, appId);
    if (!(sha256 in store)) return;
    const next = { ...store };
    delete next[sha256];
    const serialized = JSON.stringify(next);
    if (configs.compareAndSet) {
      if (await configs.compareAndSet(key, raw, serialized)) return;
      continue;
    }
    await configs.set(key, serialized);
    return;
  }
}

/** 轻量中英意图同义词簇，提升 Agent 按自然语言意图搜索表情包的命中率。 */
const INTENT_SYNONYM_GROUPS: readonly (readonly string[])[] = [
  ['celebrate', 'party', 'congrats', 'happy', 'yay', '撒花', '庆祝', '礼花', '恭喜', '开心', '上线'],
  ['ok', 'thumbsup', 'good', 'nice', 'lgtm', 'roger', 'ack', '赞', '点赞', '好的', '收到', '没问题', '可以'],
  ['facepalm', 'awkward', 'oops', 'sweat', '捂脸', '尴尬', '无语', '汗', '扶额'],
  ['laugh', 'lol', 'funny', 'haha', '哈哈', '大笑', '笑哭', '破涕为笑', '偷笑', '搞笑'],
  ['thanks', 'thx', 'grateful', 'bow', '谢谢', '感谢', '抱拳', '辛苦'],
  ['muscle', 'cheer', 'fight', 'go', '加油', '冲', '冲鸭', '努力'],
  ['thinking', 'hmm', 'wonder', '思考', '琢磨', '想想'],
  ['heart', 'love', 'like', '比心', '爱心', '喜欢', '爱了'],
  ['clap', 'applause', 'bravo', '鼓掌', '喝彩', '厉害', '强'],
  ['cat', 'cats', 'kitten', 'meow', '猫', '小猫', '猫咪'],
  ['dog', 'dogs', 'doge', 'shiba', '狗', '狗头', '柴犬'],
  ['cry', 'sob', 'sad', '哭', '大哭', '流泪', '委屈']
];

const SYNONYM_MAP = new Map<string, Set<string>>();
for (const group of INTENT_SYNONYM_GROUPS) {
  const expanded = new Set(group.map(item => item.toLowerCase()));
  for (const term of expanded) {
    const existing = SYNONYM_MAP.get(term);
    if (existing) {
      for (const word of expanded) existing.add(word);
    } else {
      SYNONYM_MAP.set(term, new Set(expanded));
    }
  }
}

function tokenizeQuery(query: string): string[] {
  return query
    .trim()
    .toLowerCase()
    .split(/[\s,，、/|_-]+/)
    .map(t => t.trim())
    .filter(Boolean);
}

function expandTerms(terms: string[]): string[] {
  const out = new Set<string>(terms);
  for (const term of terms) {
    const group = SYNONYM_MAP.get(term);
    if (group) {
      for (const syn of group) out.add(syn);
    }
  }
  return [...out];
}

export interface SearchLarkStickersInput {
  local: readonly LocalStickerAsset[];
  native: readonly ObservedNativeStickerAsset[];
  query?: string;
  tags?: readonly string[];
  source?: 'local' | 'native' | 'all';
  limit?: number;
}

export interface RankedLarkStickerMatch {
  asset: LarkStickerAsset;
  score: number;
}

export function searchLarkStickers(input: SearchLarkStickersInput): RankedLarkStickerMatch[] {
  const source = input.source ?? 'all';
  const candidates: LarkStickerAsset[] = [
    ...(source === 'native' ? [] : input.local),
    ...(source === 'local' ? [] : input.native)
  ];
  const requiredTags = (input.tags ?? []).map(t => t.trim().toLowerCase()).filter(Boolean);
  const rawQuery = input.query?.trim().toLowerCase() ?? '';
  const queryTerms = rawQuery ? tokenizeQuery(rawQuery) : [];
  const expandedTerms = expandTerms(queryTerms);
  const limit = Math.min(100, Math.max(1, Math.floor(input.limit ?? 20)));

  const scored: RankedLarkStickerMatch[] = [];
  for (const asset of candidates) {
    const lowerTags = asset.tags.map(t => t.toLowerCase());
    if (requiredTags.length > 0 && !requiredTags.every(req => lowerTags.some(t => t === req || t.includes(req)))) {
      continue;
    }

    if (!rawQuery) {
      scored.push({ asset, score: asset.source === 'local' ? 10 : 5 });
      continue;
    }

    const idLower = asset.id.toLowerCase();
    const labelLower = asset.label.toLowerCase();
    const pathLower = asset.source === 'local' ? asset.relativePath.toLowerCase() : asset.fileKey.toLowerCase();
    const nameLower = asset.source === 'local' ? asset.fileName.toLowerCase() : asset.fileKey.toLowerCase();
    const stemLower = asset.source === 'local' ? basename(asset.fileName, extname(asset.fileName)).toLowerCase() : asset.fileKey.toLowerCase();
    const extraFields = asset.source === 'local'
      ? [asset.mood?.toLowerCase(), asset.intent?.toLowerCase()].filter((v): v is string => Boolean(v))
      : [];

    let score = 0;
    if (idLower === rawQuery || pathLower === rawQuery || nameLower === rawQuery || stemLower === rawQuery) {
      score += 100;
    }
    if (labelLower === rawQuery) score += 80;
    if (lowerTags.includes(rawQuery)) score += 60;

    for (const term of queryTerms) {
      if (lowerTags.includes(term)) score += 40;
      else if (extraFields.includes(term)) score += 35;
      else if (labelLower.includes(term) || stemLower.includes(term)) score += 25;
      else if (lowerTags.some(t => t.includes(term)) || pathLower.includes(term)) score += 15;
    }

    if (score === 0) {
      for (const syn of expandedTerms) {
        if (queryTerms.includes(syn)) continue;
        if (lowerTags.includes(syn) || extraFields.includes(syn)) score += 18;
        else if (labelLower.includes(syn) || stemLower.includes(syn)) score += 12;
        else if (lowerTags.some(t => t.includes(syn)) || pathLower.includes(syn)) score += 10;
      }
    }

    if (score > 0) {
      scored.push({ asset, score });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.asset.label.localeCompare(b.asset.label, 'zh-CN') || a.asset.id.localeCompare(b.asset.id));
  return scored.slice(0, limit);
}

export function resolveStickerFromLibrary(input: {
  local: readonly LocalStickerAsset[];
  native: readonly ObservedNativeStickerAsset[];
  ref: string;
}): LarkStickerAsset | undefined {
  const trimmed = input.ref.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  const all: LarkStickerAsset[] = [...input.local, ...input.native];

  const exactId = all.find(item => item.id.toLowerCase() === lower);
  if (exactId) return exactId;

  const exactKeyOrFile = all.find(item => (
    item.source === 'native'
      ? item.fileKey === trimmed
      : item.relativePath.toLowerCase() === lower
        || item.fileName.toLowerCase() === lower
        || basename(item.fileName, extname(item.fileName)).toLowerCase() === lower
  ));
  if (exactKeyOrFile) return exactKeyOrFile;

  const ranked = searchLarkStickers({ local: input.local, native: input.native, query: trimmed, limit: 1 });
  return ranked[0]?.asset;
}
