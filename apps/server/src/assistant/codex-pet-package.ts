import { inflateRawSync } from 'node:zlib';
import { posix } from 'node:path';
import { createHash } from 'node:crypto';

/**
 * Codex Pets 素材包解析。
 *
 * codexpets.net 实际下载的 ZIP 结构（2026-12 实测 pixel-coder）：
 *   <name>/pet.json           { id, displayName, description, spritesheetPath }
 *   <name>/spritesheet.png    8 列 × 9 行；行序见 CODEX_PET_ROWS
 *   <name>/preview.png
 *   <name>/source-sheet.png
 *   <name>/validation.json    { columns, rows, cellWidth, cellHeight, cells[] }
 *
 * 这里只依赖 Node 自带 zlib，不引入 ZIP 依赖；支持 store / deflate 两种压缩方式，
 * 并对路径、大小、PNG 尺寸和 atlas 契约做校验，错误统一抛 CodexPetPackageError。
 */

export const CODEX_PET_COLUMNS = 8;
export const CODEX_PET_ROWS = 9;
export const CODEX_PET_MAX_ZIP_BYTES = 24 * 1024 * 1024;
export const CODEX_PET_MAX_ENTRY_BYTES = 20 * 1024 * 1024;
export const CODEX_PET_MAX_TOTAL_BYTES = 48 * 1024 * 1024;

/** spritesheet 行序；与 codexpets.net 的 Preview Moves 实测一致。 */
export const CODEX_PET_ROW_ORDER = [
  'idle',
  'running-right',
  'running-left',
  'waving',
  'jumping',
  'failed',
  'waiting',
  'running',
  'review',
] as const;

/** 没有 validation.json 时的默认帧数；与 Codex Pet 8x9 契约一致。 */
export const CODEX_PET_DEFAULT_FRAMES = [6, 8, 8, 4, 5, 8, 6, 6, 6] as const;

export class CodexPetPackageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CodexPetPackageError';
  }
}

export type CodexPetManifest = {
  id: string;
  name: string;
  description?: string;
  spritesheetPath: string;
};

export type CodexPetPackage = {
  id: string;
  name: string;
  description?: string;
  spritesheet: Buffer;
  preview?: Buffer;
  columns: number;
  rows: number;
  cellWidth: number;
  cellHeight: number;
  frameCounts: number[];
  warnings: string[];
};

type ZipEntry = { name: string; data: Buffer };

function fail(message: string): never {
  throw new CodexPetPackageError(message);
}

/** 读 ZIP 中央目录；只接受 store(0) / deflate(8)，拒绝加密和可疑路径。 */
export function unzipCodexPetEntries(zip: Buffer): Map<string, Buffer> {
  if (zip.length < 22) fail('不是有效的 ZIP 文件');
  if (zip.length > CODEX_PET_MAX_ZIP_BYTES) fail('宠物包过大（最大 24MB）');

  let eocd = -1;
  const scanStart = Math.max(0, zip.length - 65_557);
  for (let offset = zip.length - 22; offset >= scanStart; offset--) {
    if (zip.readUInt32LE(offset) === 0x06054b50) { eocd = offset; break; }
  }
  if (eocd < 0) fail('ZIP 缺少中央目录（可能不是完整下载的宠物包）');

  const entryCount = zip.readUInt16LE(eocd + 10);
  const directoryOffset = zip.readUInt32LE(eocd + 16);
  if (!entryCount) fail('ZIP 里没有文件');
  if (entryCount > 128) fail('ZIP 条目太多');
  if (directoryOffset >= zip.length) fail('ZIP 中央目录损坏');

  const files = new Map<string, Buffer>();
  let total = 0;
  let offset = directoryOffset;
  for (let index = 0; index < entryCount; index++) {
    if (offset + 46 > zip.length || zip.readUInt32LE(offset) !== 0x02014b50) fail('ZIP 中央目录损坏');
    const flags = zip.readUInt16LE(offset + 8);
    const method = zip.readUInt16LE(offset + 10);
    const compressedSize = zip.readUInt32LE(offset + 20);
    const uncompressedSize = zip.readUInt32LE(offset + 24);
    const nameLength = zip.readUInt16LE(offset + 28);
    const extraLength = zip.readUInt16LE(offset + 30);
    const commentLength = zip.readUInt16LE(offset + 32);
    const localOffset = zip.readUInt32LE(offset + 42);
    const rawName = zip.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    offset += 46 + nameLength + extraLength + commentLength;

    if (flags & 0x0001) fail('宠物包不能加密');
    if (method !== 0 && method !== 8) fail(`不支持的 ZIP 压缩方式：${method}`);
    if (uncompressedSize > CODEX_PET_MAX_ENTRY_BYTES) fail(`宠物包内文件过大：${rawName}`);
    total += uncompressedSize;
    if (total > CODEX_PET_MAX_TOTAL_BYTES) fail('宠物包解压后过大');

    const name = rawName.replace(/\\/g, '/').replace(/^\.\/+/, '');
    if (!name || name.endsWith('/')) continue;
    if (name.startsWith('__MACOSX/') || name.endsWith('/.DS_Store') || name === '.DS_Store') continue;
    if (name.startsWith('/') || name.split('/').includes('..')) fail(`宠物包包含非法路径：${rawName}`);

    if (localOffset + 30 > zip.length || zip.readUInt32LE(localOffset) !== 0x04034b50) fail('ZIP 本地文件头损坏');
    const localNameLength = zip.readUInt16LE(localOffset + 26);
    const localExtraLength = zip.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > zip.length) fail('ZIP 文件数据被截断');
    const compressed = zip.subarray(dataStart, dataEnd);
    let data: Buffer | undefined;
    if (method === 0) data = Buffer.from(compressed);
    else {
      try { data = inflateRawSync(compressed); }
      catch { fail(`无法解压 ${rawName}`); }
      if (data.length > CODEX_PET_MAX_ENTRY_BYTES) fail(`解压后文件过大：${rawName}`);
    }
    if (!data) fail(`无法读取 ${rawName}`);
    files.set(name, data);
  }
  if (!files.size) fail('ZIP 里没有可用文件');
  return files;
}

/** 读 PNG 的 IHDR；只依赖签名与固定偏移，不引第三方图像库。 */
export function readPngSize(buffer: Buffer): { width: number; height: number; colorType: number } {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (buffer.length < 33 || signature.some((byte, index) => buffer[index] !== byte)) fail('不是有效的 PNG 图片');
  if (buffer.toString('ascii', 12, 16) !== 'IHDR') fail('PNG 缺少 IHDR');
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  const colorType = buffer[25] ?? -1;
  if (!width || !height || width > 8192 || height > 8192) fail('PNG 尺寸不合法');
  return { width, height, colorType };
}

const normalizeId = (value: unknown, fallback?: string) => {
  const raw = typeof value === 'string' && value.trim() ? value.trim() : fallback;
  if (!raw) fail('pet.json 缺少 id');
  const slug = raw.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
  const id = slug || `pet-${createHash('sha1').update(raw).digest('hex').slice(0, 8)}`;
  if (!id || id === '.' || id === '..' || id === 'builtin') fail('pet.json 的 id 不合法');
  return id;
};

const parseManifest = (buffer: Buffer | undefined): CodexPetManifest => {
  if (!buffer) fail('宠物包缺少 pet.json');
  let value: unknown;
  try { value = JSON.parse(buffer.toString('utf8')); }
  catch { fail('pet.json 不是合法 JSON'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('pet.json 必须是对象');
  const record = value as Record<string, unknown>;
  const rawName = typeof record.displayName === 'string' ? record.displayName.trim() : '';
  if (!rawName) fail('pet.json 缺少 displayName');
  const id = normalizeId(record.id, rawName);
  // codexpets.net 的部分包把未替换的模板变量直接写进 displayName（实测 pixel-coder
  // 就是 "{{PERSON_...}}"）；把占位符去掉，空了就用 id 生成可读名字。
  const stripped = rawName.replace(/\{\{\s*[A-Z0-9_]+\s*\}\}/gi, '').replace(/\s{2,}/g, ' ').trim();
  const name = stripped || id.split(/[-_.]+/).filter(Boolean).map(part => part.charAt(0).toUpperCase() + part.slice(1)).join(' ');
  if (name.length > 80) fail('displayName 太长（最多 80 字符）');
  const description = typeof record.description === 'string' ? record.description.trim().slice(0, 300) : undefined;
  const spritesheetPath = typeof record.spritesheetPath === 'string' ? record.spritesheetPath.trim() : '';
  if (!spritesheetPath) fail('pet.json 缺少 spritesheetPath');
  return {
    id,
    name,
    ...(description ? { description } : {}),
    spritesheetPath,
  };
};

/** 找包内最浅的一层 pet.json；ZIP 常带一层同名根目录。 */
const findManifestPath = (files: Map<string, Buffer>) => {
  const candidates = [...files.keys()].filter(name => posix.basename(name) === 'pet.json');
  if (!candidates.length) fail('宠物包缺少 pet.json（应位于 ZIP 根目录或其下一层文件夹）');
  candidates.sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
  return candidates[0]!;
};

const readFrameCounts = (validationBuffer: Buffer | undefined, fallback: readonly number[]) => {
  if (!validationBuffer) return [...fallback];
  let value: unknown;
  try { value = JSON.parse(validationBuffer.toString('utf8')); }
  catch { return [...fallback]; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [...fallback];
  const record = value as Record<string, unknown>;
  if (Array.isArray(record.errors) && record.errors.length) fail('宠物包 validation.json 报告素材有错误');
  if (record.ok === false) fail('宠物包 validation.json 校验未通过');
  const cells = Array.isArray(record.cells) ? record.cells : [];
  if (!cells.length) return [...fallback];
  const counts = Array.from({ length: CODEX_PET_ROWS }, () => 0);
  for (const cell of cells) {
    if (!cell || typeof cell !== 'object') continue;
    const row = Number((cell as Record<string, unknown>).row);
    if (!Number.isInteger(row) || row < 0 || row >= CODEX_PET_ROWS) continue;
    if ((cell as Record<string, unknown>).used === true) counts[row]! += 1;
  }
  return counts.map((count, row) => count > 0 ? count : fallback[row] ?? CODEX_PET_COLUMNS);
};

export function parseCodexPetPackage(zip: Buffer): CodexPetPackage {
  const files = unzipCodexPetEntries(zip);
  const manifestPath = findManifestPath(files);
  const manifestDir = posix.dirname(manifestPath);
  const manifest = parseManifest(files.get(manifestPath));
  const spritePath = posix.normalize(posix.join(manifestDir, manifest.spritesheetPath));
  if (spritePath.startsWith('..') || spritePath.startsWith('/')) fail('spritesheetPath 不能指向包外');
  const spritesheet = files.get(spritePath);
  if (!spritesheet) fail(`宠物包缺少精灵图：${manifest.spritesheetPath}`);
  const size = readPngSize(spritesheet);
  if (size.width % CODEX_PET_COLUMNS !== 0 || size.height % CODEX_PET_ROWS !== 0) {
    fail(`精灵图必须是 ${CODEX_PET_COLUMNS}×${CODEX_PET_ROWS} 网格（当前 ${size.width}×${size.height}）`);
  }
  const cellWidth = size.width / CODEX_PET_COLUMNS;
  const cellHeight = size.height / CODEX_PET_ROWS;
  if (cellWidth < 32 || cellHeight < 32) fail('精灵图单元格太小');
  const ratio = cellWidth / cellHeight;
  if (ratio < 0.75 || ratio > 1.15) fail(`精灵图单元格比例不像 Codex Pet（${cellWidth}×${cellHeight}）`);

  const warnings: string[] = [];
  let preview: Buffer | undefined;
  const previewPath = posix.join(manifestDir, 'preview.png');
  const previewBuffer = files.get(previewPath);
  if (previewBuffer) {
    const previewSize = readPngSize(previewBuffer);
    if (previewSize.width > 4096 || previewSize.height > 4096) warnings.push('preview.png 尺寸过大，已忽略');
    else preview = previewBuffer;
  } else {
    warnings.push('宠物包没有 preview.png，列表里将直接显示精灵图');
  }

  const validation = files.get(posix.join(manifestDir, 'validation.json'));
  if (validation) {
    try {
      const parsed = JSON.parse(validation.toString('utf8')) as Record<string, unknown>;
      if (parsed.columns !== undefined && Number(parsed.columns) !== CODEX_PET_COLUMNS) fail('validation.json 的 columns 不是 8');
      if (parsed.rows !== undefined && Number(parsed.rows) !== CODEX_PET_ROWS) fail('validation.json 的 rows 不是 9');
      if (parsed.cellWidth !== undefined && Number(parsed.cellWidth) !== cellWidth) fail('validation.json 的 cellWidth 与精灵图不一致');
      if (parsed.cellHeight !== undefined && Number(parsed.cellHeight) !== cellHeight) fail('validation.json 的 cellHeight 与精灵图不一致');
    } catch (error) {
      if (error instanceof CodexPetPackageError) throw error;
      warnings.push('validation.json 无法解析，已按精灵图尺寸校验');
    }
  } else {
    warnings.push('宠物包没有 validation.json，已按 8×9 契约校验');
  }

  return {
    id: manifest.id,
    name: manifest.name,
    ...(manifest.description ? { description: manifest.description } : {}),
    spritesheet,
    ...(preview ? { preview } : {}),
    columns: CODEX_PET_COLUMNS,
    rows: CODEX_PET_ROWS,
    cellWidth,
    cellHeight,
    frameCounts: readFrameCounts(validation, CODEX_PET_DEFAULT_FRAMES),
    warnings,
  };
}
