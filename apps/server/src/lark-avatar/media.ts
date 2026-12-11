import { readFile, stat } from 'node:fs/promises';
import { basename, extname, isAbsolute, resolve } from 'node:path';

export const MAX_AVATAR_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_AVATAR_AUDIO_BYTES = 30 * 1024 * 1024;
export const MAX_AVATAR_FILE_BYTES = 100 * 1024 * 1024;

export const larkAvatarMediaErrorCodes = [
  'MEDIA_INVALID_INPUT',
  'MEDIA_NOT_FOUND',
  'MEDIA_IS_DIRECTORY',
  'MEDIA_INVALID_PATH',
  'MEDIA_UNREADABLE',
  'MEDIA_EMPTY',
  'MEDIA_TOO_LARGE',
  'MEDIA_DOWNLOAD_FAILED',
  'UNSUPPORTED_MEDIA_TYPE'
] as const;

export type LarkAvatarMediaErrorCode = (typeof larkAvatarMediaErrorCodes)[number];

export interface LarkAvatarMediaErrorOptions {
  statusCode?: number;
  hint?: string;
  source?: string;
}

export class LarkAvatarMediaError extends Error {
  readonly statusCode: number;
  readonly hint?: string;
  readonly source?: string;

  constructor(
    readonly code: LarkAvatarMediaErrorCode,
    message: string,
    options: LarkAvatarMediaErrorOptions = {}
  ) {
    super(message);
    this.name = 'LarkAvatarMediaError';
    this.statusCode = options.statusCode ?? larkAvatarMediaHttpStatus(code);
    this.hint = options.hint;
    this.source = options.source;
  }

  toJSON(): {
    code: LarkAvatarMediaErrorCode;
    message: string;
    hint?: string;
    source?: string;
  } {
    return {
      code: this.code,
      message: this.message,
      ...(this.hint ? { hint: this.hint } : {}),
      ...(this.source ? { source: this.source } : {})
    };
  }
}

export const larkAvatarMediaHttpStatus = (code: LarkAvatarMediaErrorCode): number => {
  switch (code) {
    case 'MEDIA_NOT_FOUND': return 404;
    case 'MEDIA_UNREADABLE': return 403;
    case 'MEDIA_TOO_LARGE': return 413;
    case 'MEDIA_DOWNLOAD_FAILED': return 502;
    case 'MEDIA_INVALID_INPUT':
    case 'MEDIA_IS_DIRECTORY':
    case 'MEDIA_INVALID_PATH':
    case 'MEDIA_EMPTY':
    case 'UNSUPPORTED_MEDIA_TYPE': return 400;
  }
};

export type LarkAvatarMediaCategory = 'image' | 'document' | 'archive' | 'audio' | 'video';

export interface LarkAvatarMediaLimits {
  imageBytes?: number;
  audioBytes?: number;
  fileBytes?: number;
}

export interface ResolveLarkAvatarMediaOptions {
  baseDir?: string;
  fetcher?: typeof globalThis.fetch;
  timeoutMs?: number;
  limits?: LarkAvatarMediaLimits;
}

export type ResolvedLarkAvatarImage =
  | {
      kind: 'image';
      mode: 'key';
      source: string;
      imageKey: string;
      fileName: string;
    }
  | {
      kind: 'image';
      mode: 'bytes';
      source: string;
      bytes: Uint8Array;
      fileName: string;
      mimeType: string;
      extension: string;
      size: number;
    };

export interface ResolvedLarkAvatarFile {
  kind: 'file';
  category: Exclude<LarkAvatarMediaCategory, 'image'> | 'image';
  source: string;
  bytes: Uint8Array;
  fileName: string;
  mimeType: string;
  extension: string;
  size: number;
}

export interface ExtractedInlineImages {
  text: string;
  images: string[];
}

const IMAGE_KEY_PATTERN = /^img(?:_v\d+)?_[A-Za-z0-9_-]{6,180}$/;
const HTTP_URL_PATTERN = /^https?:\/\//i;
const DATA_URI_PREFIX_PATTERN = /^data:/i;
const BASE64_DATA_URI_PATTERN = /^data:([^;,]*)(?:;charset=[^;,]+)?;base64,([\s\S]*)$/i;
const BASE64_BODY_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;
const INLINE_IMG_TAG_PATTERN = /<(?:img|image)\b([^>]*?)(?:\/>|>[\s\S]*?<\/(?:img|image)>)/gi;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 30_000;

interface DetectedType {
  mimeType: string;
  extension: string;
  category: LarkAvatarMediaCategory;
}

interface ExtensionSpec {
  mimeType: string;
  category: LarkAvatarMediaCategory;
  isText?: boolean;
  /** 文件头魔数固定且唯一，扩展名声明该类型但魔数不匹配时拒绝（防止把 HTML 报错页当 PDF/ZIP/图片上传）。 */
  requireMagic?: boolean;
}

const EXTENSION_SPECS: Record<string, ExtensionSpec> = {
  // 图片（传给 --file 时作为普通文件附件发送）
  png: { mimeType: 'image/png', category: 'image', requireMagic: true },
  jpg: { mimeType: 'image/jpeg', category: 'image', requireMagic: true },
  jpeg: { mimeType: 'image/jpeg', category: 'image', requireMagic: true },
  gif: { mimeType: 'image/gif', category: 'image', requireMagic: true },
  webp: { mimeType: 'image/webp', category: 'image', requireMagic: true },
  bmp: { mimeType: 'image/bmp', category: 'image', requireMagic: true },
  svg: { mimeType: 'image/svg+xml', category: 'document', isText: true },
  // 文档 / 办公 / 纯文本 / 数据 / 代码
  pdf: { mimeType: 'application/pdf', category: 'document', requireMagic: true },
  doc: { mimeType: 'application/msword', category: 'document' },
  docx: { mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', category: 'document' },
  xls: { mimeType: 'application/vnd.ms-excel', category: 'document' },
  xlsx: { mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', category: 'document' },
  ppt: { mimeType: 'application/vnd.ms-powerpoint', category: 'document' },
  pptx: { mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', category: 'document' },
  odt: { mimeType: 'application/vnd.oasis.opendocument.text', category: 'document' },
  ods: { mimeType: 'application/vnd.oasis.opendocument.spreadsheet', category: 'document' },
  odp: { mimeType: 'application/vnd.oasis.opendocument.presentation', category: 'document' },
  rtf: { mimeType: 'application/rtf', category: 'document', isText: true },
  csv: { mimeType: 'text/csv', category: 'document', isText: true },
  tsv: { mimeType: 'text/tab-separated-values', category: 'document', isText: true },
  txt: { mimeType: 'text/plain', category: 'document', isText: true },
  md: { mimeType: 'text/markdown', category: 'document', isText: true },
  markdown: { mimeType: 'text/markdown', category: 'document', isText: true },
  log: { mimeType: 'text/plain', category: 'document', isText: true },
  json: { mimeType: 'application/json', category: 'document', isText: true },
  jsonl: { mimeType: 'application/x-ndjson', category: 'document', isText: true },
  yaml: { mimeType: 'application/yaml', category: 'document', isText: true },
  yml: { mimeType: 'application/yaml', category: 'document', isText: true },
  xml: { mimeType: 'application/xml', category: 'document', isText: true },
  html: { mimeType: 'text/html', category: 'document', isText: true },
  htm: { mimeType: 'text/html', category: 'document', isText: true },
  css: { mimeType: 'text/css', category: 'document', isText: true },
  js: { mimeType: 'text/javascript', category: 'document', isText: true },
  mjs: { mimeType: 'text/javascript', category: 'document', isText: true },
  cjs: { mimeType: 'text/javascript', category: 'document', isText: true },
  ts: { mimeType: 'text/typescript', category: 'document', isText: true },
  tsx: { mimeType: 'text/typescript', category: 'document', isText: true },
  jsx: { mimeType: 'text/javascript', category: 'document', isText: true },
  py: { mimeType: 'text/x-python', category: 'document', isText: true },
  go: { mimeType: 'text/x-go', category: 'document', isText: true },
  rs: { mimeType: 'text/x-rust', category: 'document', isText: true },
  java: { mimeType: 'text/x-java-source', category: 'document', isText: true },
  c: { mimeType: 'text/x-c', category: 'document', isText: true },
  h: { mimeType: 'text/x-c', category: 'document', isText: true },
  cpp: { mimeType: 'text/x-c++', category: 'document', isText: true },
  hpp: { mimeType: 'text/x-c++', category: 'document', isText: true },
  sh: { mimeType: 'text/x-shellscript', category: 'document', isText: true },
  bash: { mimeType: 'text/x-shellscript', category: 'document', isText: true },
  zsh: { mimeType: 'text/x-shellscript', category: 'document', isText: true },
  sql: { mimeType: 'application/sql', category: 'document', isText: true },
  toml: { mimeType: 'application/toml', category: 'document', isText: true },
  ini: { mimeType: 'text/plain', category: 'document', isText: true },
  conf: { mimeType: 'text/plain', category: 'document', isText: true },
  diff: { mimeType: 'text/x-diff', category: 'document', isText: true },
  patch: { mimeType: 'text/x-diff', category: 'document', isText: true },
  // 压缩包
  zip: { mimeType: 'application/zip', category: 'archive', requireMagic: true },
  gz: { mimeType: 'application/gzip', category: 'archive', requireMagic: true },
  tgz: { mimeType: 'application/gzip', category: 'archive', requireMagic: true },
  tar: { mimeType: 'application/x-tar', category: 'archive' },
  bz2: { mimeType: 'application/x-bzip2', category: 'archive', requireMagic: true },
  xz: { mimeType: 'application/x-xz', category: 'archive', requireMagic: true },
  '7z': { mimeType: 'application/x-7z-compressed', category: 'archive', requireMagic: true },
  rar: { mimeType: 'application/vnd.rar', category: 'archive', requireMagic: true },
  // 音频
  mp3: { mimeType: 'audio/mpeg', category: 'audio' },
  wav: { mimeType: 'audio/wav', category: 'audio' },
  ogg: { mimeType: 'audio/ogg', category: 'audio' },
  opus: { mimeType: 'audio/opus', category: 'audio' },
  m4a: { mimeType: 'audio/mp4', category: 'audio' },
  aac: { mimeType: 'audio/aac', category: 'audio' },
  flac: { mimeType: 'audio/flac', category: 'audio' },
  amr: { mimeType: 'audio/amr', category: 'audio' },
  // 视频
  mp4: { mimeType: 'video/mp4', category: 'video' },
  mov: { mimeType: 'video/quicktime', category: 'video' },
  webm: { mimeType: 'video/webm', category: 'video' },
  mkv: { mimeType: 'video/x-matroska', category: 'video' },
  avi: { mimeType: 'video/x-msvideo', category: 'video' },
  m4v: { mimeType: 'video/x-m4v', category: 'video' },
  flv: { mimeType: 'video/x-flv', category: 'video' }
};

const MIME_TO_EXTENSION: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/bmp': 'bmp',
  'image/svg+xml': 'svg',
  'application/pdf': 'pdf',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/rtf': 'rtf',
  'text/csv': 'csv',
  'text/tab-separated-values': 'tsv',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'application/json': 'json',
  'application/x-ndjson': 'jsonl',
  'application/yaml': 'yaml',
  'text/yaml': 'yaml',
  'application/xml': 'xml',
  'text/xml': 'xml',
  'text/html': 'html',
  'application/zip': 'zip',
  'application/x-zip-compressed': 'zip',
  'application/gzip': 'gz',
  'application/x-gzip': 'gz',
  'application/x-tar': 'tar',
  'application/x-bzip2': 'bz2',
  'application/x-xz': 'xz',
  'application/x-7z-compressed': '7z',
  'application/vnd.rar': 'rar',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/ogg': 'ogg',
  'audio/opus': 'opus',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'audio/flac': 'flac',
  'audio/amr': 'amr',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
  'video/x-matroska': 'mkv',
  'video/x-msvideo': 'avi',
  'video/x-flv': 'flv'
};

const BLOCKED_EXTENSIONS = new Set([
  'exe', 'dll', 'msi', 'dmg', 'pkg', 'app', 'bin', 'iso', 'bat', 'cmd', 'com',
  'scr', 'apk', 'ipa', 'deb', 'rpm', 'so', 'dylib', 'elf', 'o', 'obj', 'class', 'wasm'
]);

const OOXML_EXTENSIONS = new Set(['docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp']);
const OLE2_EXTENSIONS = new Set(['doc', 'xls', 'ppt']);

export const isLarkImageKey = (source: string): boolean => {
  const trimmed = source.trim();
  if (!trimmed || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('.')) return false;
  return IMAGE_KEY_PATTERN.test(trimmed);
};

export const isRemoteMediaSource = (source: string): boolean => HTTP_URL_PATTERN.test(source.trim());
export const isDataUriMediaSource = (source: string): boolean => DATA_URI_PREFIX_PATTERN.test(source.trim());

export const formatMediaBytes = (bytes: number): string => {
  if (bytes >= 1024 * 1024) {
    const mb = bytes / (1024 * 1024);
    return Number.isInteger(mb) ? `${mb} MB` : `${mb.toFixed(2)} MB`;
  }
  if (bytes >= 1024) {
    const kb = bytes / 1024;
    return Number.isInteger(kb) ? `${kb} KB` : `${kb.toFixed(1)} KB`;
  }
  return `${bytes} B`;
};

const startsWithBytes = (bytes: Uint8Array, signature: number[], offset = 0): boolean => {
  if (bytes.byteLength < offset + signature.length) return false;
  for (let index = 0; index < signature.length; index += 1) {
    if (bytes[offset + index] !== signature[index]) return false;
  }
  return true;
};

const matchesAscii = (bytes: Uint8Array, text: string, offset = 0): boolean => {
  if (bytes.byteLength < offset + text.length) return false;
  for (let index = 0; index < text.length; index += 1) {
    if (bytes[offset + index] !== text.charCodeAt(index)) return false;
  }
  return true;
};

/** 仅按文件魔数识别支持的图片格式：PNG、JPEG、GIF、WebP、BMP。 */
export function detectImageMagic(bytes: Uint8Array): DetectedType | undefined {
  if (startsWithBytes(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return { mimeType: 'image/png', extension: 'png', category: 'image' };
  }
  if (startsWithBytes(bytes, [0xff, 0xd8, 0xff])) {
    return { mimeType: 'image/jpeg', extension: 'jpg', category: 'image' };
  }
  if (matchesAscii(bytes, 'GIF87a') || matchesAscii(bytes, 'GIF89a')) {
    return { mimeType: 'image/gif', extension: 'gif', category: 'image' };
  }
  if (bytes.byteLength >= 12 && matchesAscii(bytes, 'RIFF', 0) && matchesAscii(bytes, 'WEBP', 8)) {
    return { mimeType: 'image/webp', extension: 'webp', category: 'image' };
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return { mimeType: 'image/bmp', extension: 'bmp', category: 'image' };
  }
  return undefined;
}

const isExecutableBinary = (bytes: Uint8Array): boolean => {
  // ELF
  if (startsWithBytes(bytes, [0x7f, 0x45, 0x4c, 0x46])) return true;
  // Mach-O 32/64 & universal binary
  if (
    startsWithBytes(bytes, [0xfe, 0xed, 0xfa, 0xce])
    || startsWithBytes(bytes, [0xce, 0xfa, 0xed, 0xfe])
    || startsWithBytes(bytes, [0xfe, 0xed, 0xfa, 0xcf])
    || startsWithBytes(bytes, [0xcf, 0xfa, 0xed, 0xfe])
    || startsWithBytes(bytes, [0xca, 0xfe, 0xba, 0xbe])
  ) {
    return true;
  }
  // WebAssembly binary
  if (startsWithBytes(bytes, [0x00, 0x61, 0x73, 0x6d])) return true;
  // PE/COFF (Windows EXE/DLL): MZ + PE header pointer or binary NULs inside header
  if (bytes.byteLength >= 64 && bytes[0] === 0x4d && bytes[1] === 0x5a) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const peOffset = view.getUint32(60, true);
    if (peOffset > 0 && peOffset + 4 <= bytes.byteLength && matchesAscii(bytes, 'PE\0\0', peOffset)) {
      return true;
    }
    const headerSlice = bytes.subarray(2, 64);
    if (headerSlice.includes(0x00)) return true;
  }
  return false;
};

const hasUnexpectedBinaryNuls = (bytes: Uint8Array): boolean => {
  if (bytes.byteLength >= 2) {
    const b0 = bytes[0];
    const b1 = bytes[1];
    // UTF-16 BOM 允许包含 0x00
    if ((b0 === 0xff && b1 === 0xfe) || (b0 === 0xfe && b1 === 0xff)) return false;
  }
  const sample = bytes.subarray(0, Math.min(bytes.byteLength, 4096));
  return sample.includes(0x00);
};

const normalizedExtension = (fileName: string | undefined): string => {
  if (!fileName) return '';
  const ext = extname(fileName).replace(/^\./, '').trim().toLowerCase();
  return ext;
};

const normalizeMime = (value: string | undefined): string =>
  (value ?? '').split(';', 1)[0]?.trim().toLowerCase() ?? '';

const hasPdfHeader = (bytes: Uint8Array): boolean => {
  const limit = Math.min(bytes.byteLength, 1024);
  const head = Buffer.from(bytes.subarray(0, limit)).toString('latin1');
  return head.includes('%PDF-');
};

/** 按文件魔数识别常见文档 / 压缩包 / 音频 / 视频 / 图片类型。 */
export function detectFileMagic(bytes: Uint8Array, extHint = ''): DetectedType | undefined {
  const image = detectImageMagic(bytes);
  if (image) return image;
  if (hasPdfHeader(bytes)) {
    return { mimeType: 'application/pdf', extension: 'pdf', category: 'document' };
  }
  if (
    startsWithBytes(bytes, [0x50, 0x4b, 0x03, 0x04])
    || startsWithBytes(bytes, [0x50, 0x4b, 0x05, 0x06])
    || startsWithBytes(bytes, [0x50, 0x4b, 0x07, 0x08])
  ) {
    if (OOXML_EXTENSIONS.has(extHint)) {
      const spec = EXTENSION_SPECS[extHint]!;
      return { mimeType: spec.mimeType, extension: extHint, category: spec.category };
    }
    return { mimeType: 'application/zip', extension: 'zip', category: 'archive' };
  }
  if (startsWithBytes(bytes, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) {
    if (OLE2_EXTENSIONS.has(extHint)) {
      const spec = EXTENSION_SPECS[extHint]!;
      return { mimeType: spec.mimeType, extension: extHint, category: spec.category };
    }
    return { mimeType: 'application/msword', extension: 'doc', category: 'document' };
  }
  if (startsWithBytes(bytes, [0x1f, 0x8b])) {
    return { mimeType: 'application/gzip', extension: extHint === 'tgz' ? 'tgz' : 'gz', category: 'archive' };
  }
  if (matchesAscii(bytes, 'BZh')) {
    return { mimeType: 'application/x-bzip2', extension: 'bz2', category: 'archive' };
  }
  if (startsWithBytes(bytes, [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00])) {
    return { mimeType: 'application/x-xz', extension: 'xz', category: 'archive' };
  }
  if (startsWithBytes(bytes, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])) {
    return { mimeType: 'application/x-7z-compressed', extension: '7z', category: 'archive' };
  }
  if (startsWithBytes(bytes, [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07])) {
    return { mimeType: 'application/vnd.rar', extension: 'rar', category: 'archive' };
  }
  if (bytes.byteLength >= 262 && matchesAscii(bytes, 'ustar', 257)) {
    return { mimeType: 'application/x-tar', extension: 'tar', category: 'archive' };
  }
  // Audio
  if (
    matchesAscii(bytes, 'ID3')
    || (bytes.byteLength >= 2 && bytes[0] === 0xff && (bytes[1] === 0xfb || bytes[1] === 0xf3 || bytes[1] === 0xf2))
  ) {
    return { mimeType: 'audio/mpeg', extension: 'mp3', category: 'audio' };
  }
  if (bytes.byteLength >= 12 && matchesAscii(bytes, 'RIFF', 0) && matchesAscii(bytes, 'WAVE', 8)) {
    return { mimeType: 'audio/wav', extension: 'wav', category: 'audio' };
  }
  if (matchesAscii(bytes, 'OggS')) {
    const isOpus = extHint === 'opus' || matchesAscii(bytes, 'OpusHead', 28);
    return { mimeType: isOpus ? 'audio/opus' : 'audio/ogg', extension: isOpus ? 'opus' : 'ogg', category: 'audio' };
  }
  if (matchesAscii(bytes, 'fLaC')) {
    return { mimeType: 'audio/flac', extension: 'flac', category: 'audio' };
  }
  if (matchesAscii(bytes, '#!AMR')) {
    return { mimeType: 'audio/amr', extension: 'amr', category: 'audio' };
  }
  // Video & ISO BMFF (MP4 / MOV / M4A / M4V)
  if (bytes.byteLength >= 12 && matchesAscii(bytes, 'ftyp', 4)) {
    const brand = Buffer.from(bytes.subarray(8, 12)).toString('ascii');
    if (extHint === 'm4a' || brand === 'M4A ' || brand === 'M4B ') {
      return { mimeType: 'audio/mp4', extension: 'm4a', category: 'audio' };
    }
    if (extHint === 'mov' || brand === 'qt  ') {
      return { mimeType: 'video/quicktime', extension: 'mov', category: 'video' };
    }
    return { mimeType: 'video/mp4', extension: extHint === 'm4v' ? 'm4v' : 'mp4', category: 'video' };
  }
  if (startsWithBytes(bytes, [0x1a, 0x45, 0xdf, 0xa3])) {
    if (extHint === 'mkv') return { mimeType: 'video/x-matroska', extension: 'mkv', category: 'video' };
    return { mimeType: 'video/webm', extension: 'webm', category: 'video' };
  }
  if (bytes.byteLength >= 12 && matchesAscii(bytes, 'RIFF', 0) && matchesAscii(bytes, 'AVI ', 8)) {
    return { mimeType: 'video/x-msvideo', extension: 'avi', category: 'video' };
  }
  if (startsWithBytes(bytes, [0x46, 0x4c, 0x56, 0x01])) {
    return { mimeType: 'video/x-flv', extension: 'flv', category: 'video' };
  }
  return undefined;
}

const sanitizeFileName = (raw: string | undefined, fallbackStem: string, ext: string): string => {
  const cleaned = (raw ?? '')
    .replace(/[\r\n\0]/g, '')
    .split(/[\\/]/)
    .pop()
    ?.trim() ?? '';
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return `${fallbackStem}.${ext}`;
  }
  return normalizedExtension(cleaned) ? cleaned : `${cleaned}.${ext}`;
};

const fileNameFromContentDisposition = (header: string | null): string | undefined => {
  if (!header) return undefined;
  const star = /filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\s]+)/i.exec(header)?.[1];
  if (star) {
    try {
      return decodeURIComponent(star.replace(/^["']|["']$/g, ''));
    } catch {
      return star.replace(/^["']|["']$/g, '');
    }
  }
  const plain = /filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;\s]+)/i.exec(header);
  return (plain?.[1] ?? plain?.[2])?.trim();
};

const fileNameFromUrl = (rawUrl: string): string | undefined => {
  try {
    const parsed = new URL(rawUrl);
    const segment = parsed.pathname.split('/').filter(Boolean).pop();
    if (!segment) return undefined;
    try {
      return decodeURIComponent(segment);
    } catch {
      return segment;
    }
  } catch {
    return undefined;
  }
};

interface RawLoadedMedia {
  bytes: Uint8Array;
  fileNameHint?: string;
  mimeHint?: string;
}

const loadDataUri = (source: string, kind: 'image' | 'file', maxBytes: number): RawLoadedMedia => {
  const label = kind === 'image' ? '图片' : '文件';
  const match = BASE64_DATA_URI_PATTERN.exec(source);
  if (!match) {
    throw new LarkAvatarMediaError(
      'MEDIA_INVALID_INPUT',
      `无法解析 data URI ${label}：请使用 data:<mime>;base64,<data> 格式`,
      { source }
    );
  }
  const mimeHint = normalizeMime(match[1]);
  const payload = (match[2] ?? '').replace(/\s+/g, '');
  if (!payload) {
    throw new LarkAvatarMediaError('MEDIA_EMPTY', `data URI ${label}内容为空`, { source });
  }
  if (payload.length % 4 !== 0 || !BASE64_BODY_PATTERN.test(payload)) {
    throw new LarkAvatarMediaError('MEDIA_INVALID_INPUT', `data URI ${label}的 base64 数据格式无效`, { source });
  }
  const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0;
  const estimatedSize = Math.floor((payload.length * 3) / 4) - padding;
  if (estimatedSize > maxBytes) {
    throw new LarkAvatarMediaError(
      'MEDIA_TOO_LARGE',
      `${label}体积超出上限（${formatMediaBytes(estimatedSize)} > ${formatMediaBytes(maxBytes)}）`,
      { source }
    );
  }
  const bytes = Uint8Array.from(Buffer.from(payload, 'base64'));
  if (!bytes.byteLength) {
    throw new LarkAvatarMediaError('MEDIA_EMPTY', `data URI ${label}内容为空`, { source });
  }
  if (bytes.byteLength > maxBytes) {
    throw new LarkAvatarMediaError(
      'MEDIA_TOO_LARGE',
      `${label}体积超出上限（${formatMediaBytes(bytes.byteLength)} > ${formatMediaBytes(maxBytes)}）`,
      { source }
    );
  }
  const extFromMime = MIME_TO_EXTENSION[mimeHint];
  return {
    bytes,
    ...(mimeHint ? { mimeHint } : {}),
    ...(extFromMime ? { fileNameHint: `inline-${kind}.${extFromMime}` } : {})
  };
};

const readResponseBytesWithLimit = async (
  response: Response,
  maxBytes: number,
  label: string,
  source: string
): Promise<Uint8Array> => {
  const contentLengthHeader = response.headers.get('content-length');
  if (contentLengthHeader) {
    const contentLength = Number(contentLengthHeader);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new LarkAvatarMediaError(
        'MEDIA_TOO_LARGE',
        `远程${label}体积超出上限（${formatMediaBytes(contentLength)} > ${formatMediaBytes(maxBytes)}）：${source}`,
        { source }
      );
    }
  }

  if (!response.body) {
    const buffer = new Uint8Array(await response.arrayBuffer());
    if (buffer.byteLength > maxBytes) {
      throw new LarkAvatarMediaError(
        'MEDIA_TOO_LARGE',
        `远程${label}体积超出上限（${formatMediaBytes(buffer.byteLength)} > ${formatMediaBytes(maxBytes)}）：${source}`,
        { source }
      );
    }
    return buffer;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new LarkAvatarMediaError(
          'MEDIA_TOO_LARGE',
          `远程${label}体积超出上限（超过 ${formatMediaBytes(maxBytes)}）：${source}`,
          { source }
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
};

const loadRemoteUrl = async (
  source: string,
  kind: 'image' | 'file',
  maxBytes: number,
  fetcher: typeof globalThis.fetch,
  timeoutMs: number
): Promise<RawLoadedMedia> => {
  const label = kind === 'image' ? '图片' : '文件';
  let parsed: URL;
  try {
    parsed = new URL(source);
  } catch {
    throw new LarkAvatarMediaError('MEDIA_INVALID_INPUT', `无效的${label} URL：${source}`, { source });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new LarkAvatarMediaError('MEDIA_INVALID_INPUT', `仅支持 http/https ${label}链接：${source}`, { source });
  }

  let response: Response;
  try {
    response = await fetcher(parsed.toString(), {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (error) {
    throw new LarkAvatarMediaError(
      'MEDIA_DOWNLOAD_FAILED',
      `下载${label}失败（${source}）：${error instanceof Error ? error.message : String(error)}`,
      { source }
    );
  }

  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new LarkAvatarMediaError(
      'MEDIA_DOWNLOAD_FAILED',
      `下载${label}失败：HTTP ${response.status}（${source}）`,
      { source }
    );
  }

  const bytes = await readResponseBytesWithLimit(response, maxBytes, label, source);
  if (!bytes.byteLength) {
    throw new LarkAvatarMediaError('MEDIA_EMPTY', `下载到的${label}为空（0 字节）：${source}`, { source });
  }

  const mimeHint = normalizeMime(response.headers.get('content-type') ?? undefined);
  const fileNameHint = fileNameFromContentDisposition(response.headers.get('content-disposition'))
    ?? fileNameFromUrl(parsed.toString());
  return {
    bytes,
    ...(fileNameHint ? { fileNameHint } : {}),
    ...(mimeHint ? { mimeHint } : {})
  };
};

const loadLocalFile = async (
  source: string,
  kind: 'image' | 'file',
  maxBytes: number,
  baseDir?: string
): Promise<RawLoadedMedia> => {
  const label = kind === 'image' ? '图片' : '文件';
  const filePath = isAbsolute(source) ? source : baseDir ? resolve(baseDir, source) : resolve(source);
  let info;
  try {
    info = await stat(filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new LarkAvatarMediaError('MEDIA_NOT_FOUND', `本地${label}不存在：${source}`, { source });
    }
    if (code === 'EACCES' || code === 'EPERM') {
      throw new LarkAvatarMediaError('MEDIA_UNREADABLE', `本地${label}无读取权限：${source}`, { source });
    }
    throw new LarkAvatarMediaError(
      'MEDIA_UNREADABLE',
      `无法访问本地${label}（${source}）：${error instanceof Error ? error.message : String(error)}`,
      { source }
    );
  }
  if (info.isDirectory()) {
    throw new LarkAvatarMediaError('MEDIA_IS_DIRECTORY', `路径是目录而非${label}：${source}`, { source });
  }
  if (!info.isFile()) {
    throw new LarkAvatarMediaError('MEDIA_INVALID_PATH', `路径不是常规文件：${source}`, { source });
  }
  if (info.size === 0) {
    throw new LarkAvatarMediaError('MEDIA_EMPTY', `本地${label}为空（0 字节）：${source}`, { source });
  }
  if (info.size > maxBytes) {
    throw new LarkAvatarMediaError(
      'MEDIA_TOO_LARGE',
      `${label}体积超出上限（${formatMediaBytes(info.size)} > ${formatMediaBytes(maxBytes)}）：${source}`,
      { source }
    );
  }
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await readFile(filePath));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'EACCES' || code === 'EPERM') {
      throw new LarkAvatarMediaError('MEDIA_UNREADABLE', `本地${label}无读取权限：${source}`, { source });
    }
    throw new LarkAvatarMediaError(
      'MEDIA_UNREADABLE',
      `读取本地${label}失败（${source}）：${error instanceof Error ? error.message : String(error)}`,
      { source }
    );
  }
  if (!bytes.byteLength) {
    throw new LarkAvatarMediaError('MEDIA_EMPTY', `本地${label}为空（0 字节）：${source}`, { source });
  }
  if (bytes.byteLength > maxBytes) {
    throw new LarkAvatarMediaError(
      'MEDIA_TOO_LARGE',
      `${label}体积超出上限（${formatMediaBytes(bytes.byteLength)} > ${formatMediaBytes(maxBytes)}）：${source}`,
      { source }
    );
  }
  return {
    bytes,
    fileNameHint: basename(filePath)
  };
};

const loadMediaBytes = async (
  source: string,
  kind: 'image' | 'file',
  maxBytes: number,
  options: ResolveLarkAvatarMediaOptions
): Promise<RawLoadedMedia> => {
  if (isDataUriMediaSource(source)) return loadDataUri(source, kind, maxBytes);
  if (isRemoteMediaSource(source)) {
    return loadRemoteUrl(
      source,
      kind,
      maxBytes,
      options.fetcher ?? globalThis.fetch,
      options.timeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS
    );
  }
  return loadLocalFile(source, kind, maxBytes, options.baseDir);
};

/**
 * 解析并严格校验待发送图片：支持本地路径、http(s) URL、base64 data URI 或已有 img_* image_key。
 * 图片只认文件头魔数（PNG / JPEG / GIF / WebP / BMP），绝不把图片静默降级为链接。
 */
export async function resolveLarkAvatarImage(
  rawSource: string,
  options: ResolveLarkAvatarMediaOptions = {}
): Promise<ResolvedLarkAvatarImage> {
  const source = rawSource.trim();
  if (!source) {
    throw new LarkAvatarMediaError('MEDIA_INVALID_INPUT', '图片来源不能为空');
  }
  if (isLarkImageKey(source)) {
    return {
      kind: 'image',
      mode: 'key',
      source,
      imageKey: source,
      fileName: source
    };
  }

  const maxBytes = options.limits?.imageBytes ?? MAX_AVATAR_IMAGE_BYTES;
  const loaded = await loadMediaBytes(source, 'image', maxBytes, options);
  const detected = detectImageMagic(loaded.bytes);
  if (!detected) {
    const label = loaded.fileNameHint || (isDataUriMediaSource(source) ? (loaded.mimeHint || 'data-uri') : source);
    throw new LarkAvatarMediaError(
      'UNSUPPORTED_MEDIA_TYPE',
      `不支持的图片格式（${label}）：仅支持 PNG、JPEG、GIF、WebP、BMP`,
      {
        source,
        hint: '请确认文件内容为有效图片；如需发送文档/压缩包/SVG 等附件，请改用 --file'
      }
    );
  }

  const fileName = sanitizeFileName(loaded.fileNameHint, 'image', detected.extension);
  return {
    kind: 'image',
    mode: 'bytes',
    source,
    bytes: loaded.bytes,
    fileName,
    mimeType: detected.mimeType,
    extension: detected.extension,
    size: loaded.bytes.byteLength
  };
}

/**
 * 解析并严格校验待发送文件附件：支持本地路径、http(s) URL、base64 data URI。
 * 结合文件魔数与扩展名识别常见文档、办公文件、压缩包、音视频与文本/代码，显式拒绝可执行程序与未知类型。
 */
export async function resolveLarkAvatarFile(
  rawSource: string,
  options: ResolveLarkAvatarMediaOptions = {}
): Promise<ResolvedLarkAvatarFile> {
  const source = rawSource.trim();
  if (!source) {
    throw new LarkAvatarMediaError('MEDIA_INVALID_INPUT', '文件来源不能为空');
  }

  const maxFileBytes = options.limits?.fileBytes ?? MAX_AVATAR_FILE_BYTES;
  const maxAudioBytes = options.limits?.audioBytes ?? MAX_AVATAR_AUDIO_BYTES;
  const initialCap = Math.max(maxFileBytes, maxAudioBytes);
  const loaded = await loadMediaBytes(source, 'file', initialCap, options);

  const extFromName = normalizedExtension(loaded.fileNameHint);
  const extFromMime = loaded.mimeHint ? MIME_TO_EXTENSION[loaded.mimeHint] ?? '' : '';
  const extHint = extFromName || extFromMime;
  const label = loaded.fileNameHint || (isDataUriMediaSource(source) ? (loaded.mimeHint || 'data-uri') : source);

  if (extFromName && BLOCKED_EXTENSIONS.has(extFromName)) {
    throw new LarkAvatarMediaError(
      'UNSUPPORTED_MEDIA_TYPE',
      `不支持的文件类型（.${extFromName}）：${label}`,
      {
        source,
        hint: '仅支持常见文档（PDF/Office/TXT/MD/JSON/CSV 等）、压缩包（ZIP/GZ/TAR/7Z/RAR）、音视频与图片文件'
      }
    );
  }
  if (isExecutableBinary(loaded.bytes)) {
    throw new LarkAvatarMediaError(
      'UNSUPPORTED_MEDIA_TYPE',
      `检测到可执行程序二进制文件，已拒绝发送：${label}`,
      {
        source,
        hint: '仅支持常见文档、压缩包、音视频与图片文件；如需传输构建产物请先打包为压缩包'
      }
    );
  }

  const magicDetected = detectFileMagic(loaded.bytes, extHint);
  let detected: DetectedType | undefined = magicDetected;

  if (!detected && extHint) {
    const spec = EXTENSION_SPECS[extHint];
    if (spec) {
      if (spec.requireMagic) {
        throw new LarkAvatarMediaError(
          'UNSUPPORTED_MEDIA_TYPE',
          `文件内容与扩展名 .${extHint} 不匹配（文件头魔数校验失败）：${label}`,
          { source }
        );
      }
      if (spec.isText && hasUnexpectedBinaryNuls(loaded.bytes)) {
        throw new LarkAvatarMediaError(
          'UNSUPPORTED_MEDIA_TYPE',
          `文件内容与文本扩展名 .${extHint} 不匹配（包含二进制数据）：${label}`,
          { source }
        );
      }
      detected = {
        mimeType: spec.mimeType,
        extension: extHint,
        category: spec.category
      };
    }
  }

  if (!detected) {
    throw new LarkAvatarMediaError(
      'UNSUPPORTED_MEDIA_TYPE',
      `无法识别或不支持的文件类型：${label}`,
      {
        source,
        hint: '仅支持常见文档（PDF/Office/TXT/MD/JSON/CSV 等）、压缩包（ZIP/GZ/TAR/7Z/RAR）、音频、视频与图片文件'
      }
    );
  }

  const categoryLimit = detected.category === 'audio' ? maxAudioBytes : maxFileBytes;
  if (loaded.bytes.byteLength > categoryLimit) {
    const categoryName = detected.category === 'audio' ? '音频文件' : '文件';
    throw new LarkAvatarMediaError(
      'MEDIA_TOO_LARGE',
      `${categoryName}体积超出上限（${formatMediaBytes(loaded.bytes.byteLength)} > ${formatMediaBytes(categoryLimit)}）：${source}`,
      { source }
    );
  }

  const fileName = sanitizeFileName(loaded.fileNameHint, 'attachment', detected.extension);
  return {
    kind: 'file',
    category: detected.category,
    source,
    bytes: loaded.bytes,
    fileName,
    mimeType: detected.mimeType,
    extension: detected.extension,
    size: loaded.bytes.byteLength
  };
}

/**
 * 从正文中提取内联 <img src="..."/> / <image src="..."/> 标签。
 * 不含标签时原样返回 text，保持现有纯文本行为完全不变。
 */
export function extractInlineImages(text: string): ExtractedInlineImages {
  INLINE_IMG_TAG_PATTERN.lastIndex = 0;
  const matches: Array<{ index: number; length: number; src: string }> = [];
  let match: RegExpExecArray | null;
  while ((match = INLINE_IMG_TAG_PATTERN.exec(text))) {
    const attrs = match[1] ?? '';
    const srcMatch = /(?:^|\s)src\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
    const src = (srcMatch?.[1] ?? srcMatch?.[2] ?? '').trim();
    if (!src) {
      throw new LarkAvatarMediaError(
        'MEDIA_INVALID_INPUT',
        `内联图片标签缺少有效的 src 属性：${match[0]}`
      );
    }
    matches.push({ index: match.index, length: match[0].length, src });
  }
  if (!matches.length) return { text, images: [] };

  let out = '';
  let cursor = 0;
  for (const item of matches) {
    const before = text.slice(cursor, item.index);
    const afterStart = item.index + item.length;
    const nextChar = text[afterStart] ?? '';
    if (out.endsWith(' ') && before.startsWith(' ')) {
      out += before.slice(1);
    } else {
      out += before;
    }
    if (out.endsWith(' ') && nextChar === ' ') {
      out = out.slice(0, -1);
    }
    cursor = afterStart;
  }
  const tail = text.slice(cursor);
  if (out.endsWith(' ') && tail.startsWith(' ')) {
    out += tail.slice(1);
  } else {
    out += tail;
  }
  const cleaned = out
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return {
    text: cleaned,
    images: matches.map(item => item.src)
  };
}
