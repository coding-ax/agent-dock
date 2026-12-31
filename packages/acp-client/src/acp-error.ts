export const MAX_ACP_ERROR_TEXT_CHARS = 4_000;
export const MAX_ACP_ERROR_DETAILS_SERIALIZED_CHARS = 8_192;
const MAX_ACP_ERROR_CAUSE_DEPTH = 6;
const MAX_ACP_ERROR_DETAILS_DEPTH = 6;
const MAX_ACP_ERROR_DETAILS_KEYS = 32;
const MAX_ACP_ERROR_DETAILS_ITEMS = 32;
const TRUNCATION_SUFFIX = '… [truncated]';

const GENERIC_INTERNAL_ERROR_RE = /^internal(?:\s+server)?\s+error$/i;

const SENSITIVE_KEY_RE = /^(?:authorization|proxy[-_]?authorization|cookie|set[-_]?cookie|x[-_]?api[-_]?key|api[-_]?key|apikey|app[-_]?secret|client[-_]?secret|access[-_]?token|refresh[-_]?token|auth[-_]?token|id[-_]?token|private[-_]?key|secret(?:[-_]?key)?|password|passwd|token|credential|credentials|agentdock_group_tools_token)$/i;

/**
 * 对错误消息和详情中的敏感凭证进行脱敏，保留诊断信息与 JSON-RPC 详情原文结构。
 * 注意：刻意不把 JSON-RPC 信封折叠成顶层 `error.message`，避免把 `error.data.details` 洗掉。
 */
export function redactAcpErrorText(text: string): string {
  if (!text) return text;
  return text
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]')
    .replace(/((?:Proxy-)?Authorization[ \t]*:[ \t]*(?:Bearer|Basic|Token)[ \t]+)(?!\[REDACTED\])(?!\s*\[REDACTED\])([^\s'",}\])）;；。]+)/gi, '$1[REDACTED]')
    .replace(/(\bBearer[ \t]+)(?!\s*\[REDACTED\])([A-Za-z0-9._~+/=-]{12,})/g, '$1[REDACTED]')
    .replace(/(\b(?:Cookie|Set-Cookie|x-api-key)[ \t]*:[ \t]*)(?!\s*\[REDACTED\])([^\r\n'",}\])）;；。]+)/gi, '$1[REDACTED]')
    .replace(/(agentdock_group_tools_token[ \t]*[=:][ \t]*['"]?)(?!\s*\[REDACTED\])([^\s'",}\])）;；。]+)/gi, '$1[REDACTED]')
    .replace(/("(?:authorization|proxy[-_]?authorization|cookie|set[-_]?cookie|x[-_]?api[-_]?key|api[-_]?key|apikey|app[-_]?secret|client[-_]?secret|access[-_]?token|refresh[-_]?token|auth[-_]?token|id[-_]?token|private[-_]?key|secret(?:[-_]?key)?|password|passwd|token|credential|agentdock_group_tools_token)"\s*:\s*")(?!\s*\[REDACTED\])([^"]*)(")/gi, '$1[REDACTED]$3')
    .replace(/([?&](?:api_key|apikey|access_token|refresh_token|token|secret|client_secret|app_secret|auth|sig|signature)=)(?!\[REDACTED\])([^&#\s'"]+)/gi, '$1[REDACTED]')
    .replace(/(\b(?:app_secret|api_key|apikey|access_token|refresh_token|client_secret|auth_token|id_token|private_key|password|passwd|secret_key|token)[ \t]*[=:][ \t]*['"]?)(?!\s*\[REDACTED\])([^\s'",}\])）;；。]{6,})/gi, '$1[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|cli_[A-Za-z0-9]{12,}|t-[A-Za-z0-9._-]{16,}|v1\.[A-Za-z0-9_-]{32,}|AIza[0-9A-Za-z_-]{20,})\b/g, '[REDACTED]');
}

function truncateText(text: string, maxChars = MAX_ACP_ERROR_TEXT_CHARS): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= TRUNCATION_SUFFIX.length) return text.slice(0, Math.max(0, maxChars));
  return `${text.slice(0, maxChars - TRUNCATION_SUFFIX.length)}${TRUNCATION_SUFFIX}`;
}

function safeGet(target: unknown, key: string): unknown {
  if (!target || typeof target !== 'object') return undefined;
  try {
    return (target as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function isPlainOrRecordObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function isGenericInternalError(message: string): boolean {
  return GENERIC_INTERNAL_ERROR_RE.test(message.trim());
}

export interface SanitizeAcpErrorOptions {
  maxStringChars?: number;
  maxSerializedChars?: number;
}

/**
 * 安全净化任意错误详情载荷：
 * - 递归脱敏敏感键名与凭据文本；
 * - 防循环引用、深层嵌套、超大对象/数组与抛错 getter；
 * - 保证最终值可安全 `JSON.stringify` 且受总字节/字符预算约束。
 */
export function sanitizeAcpErrorDetails(value: unknown, options: SanitizeAcpErrorOptions = {}): unknown {
  if (value === undefined) return undefined;
  const maxStringChars = options.maxStringChars ?? MAX_ACP_ERROR_TEXT_CHARS;
  const maxSerializedChars = options.maxSerializedChars ?? MAX_ACP_ERROR_DETAILS_SERIALIZED_CHARS;
  const seen = new WeakSet<object>();

  const sanitize = (input: unknown, depth: number): unknown => {
    if (input === null || input === undefined) return input;
    if (typeof input === 'string') return truncateText(redactAcpErrorText(input), maxStringChars);
    if (typeof input === 'boolean') return input;
    if (typeof input === 'number') return Number.isFinite(input) ? input : String(input);
    if (typeof input === 'bigint') return input.toString();
    if (typeof input === 'symbol' || typeof input === 'function') return String(input);
    if (typeof input !== 'object') return String(input);

    if (seen.has(input)) return '[Circular]';
    if (depth >= MAX_ACP_ERROR_DETAILS_DEPTH) return '[MaxDepth]';
    seen.add(input);

    try {
      if (Array.isArray(input)) {
        const limit = Math.min(input.length, MAX_ACP_ERROR_DETAILS_ITEMS);
        const out: unknown[] = [];
        for (let i = 0; i < limit; i += 1) {
          let item: unknown;
          try { item = input[i]; } catch { item = '[Unreadable]'; }
          out.push(sanitize(item, depth + 1));
        }
        if (input.length > limit) {
          out.push(`[... ${input.length - limit} more items]`);
        }
        return out;
      }

      if (input instanceof Error) {
        const out: Record<string, unknown> = {
          name: typeof input.name === 'string' ? input.name : 'Error',
          message: truncateText(redactAcpErrorText(typeof input.message === 'string' ? input.message : String(input)), maxStringChars)
        };
        const code = safeGet(input, 'code');
        if (typeof code === 'string' || typeof code === 'number') out.code = code;
        const data = safeGet(input, 'data');
        if (data !== undefined) out.data = sanitize(data, depth + 1);
        const acp = safeGet(input, 'acp');
        if (acp !== undefined) out.acp = sanitize(acp, depth + 1);
        const cause = safeGet(input, 'cause');
        if (cause !== undefined) out.cause = sanitize(cause, depth + 1);
        return out;
      }

      let keys: string[];
      try {
        keys = Object.keys(input);
      } catch {
        return '[Unreadable]';
      }
      const out: Record<string, unknown> = {};
      const limit = Math.min(keys.length, MAX_ACP_ERROR_DETAILS_KEYS);
      for (let i = 0; i < limit; i += 1) {
        const key = keys[i]!;
        if (SENSITIVE_KEY_RE.test(key)) {
          out[key] = '[REDACTED]';
          continue;
        }
        let fieldVal: unknown;
        try {
          fieldVal = (input as Record<string, unknown>)[key];
        } catch {
          out[key] = '[Unreadable]';
          continue;
        }
        if (fieldVal === undefined || typeof fieldVal === 'function' || typeof fieldVal === 'symbol') continue;
        out[key] = sanitize(fieldVal, depth + 1);
      }
      if (keys.length > limit) {
        out['[...truncatedKeys]'] = keys.length - limit;
      }
      return out;
    } finally {
      seen.delete(input);
    }
  };

  const sanitized = sanitize(value, 0);
  if (typeof sanitized === 'string') {
    return truncateText(sanitized, Math.min(maxStringChars, maxSerializedChars));
  }
  if (sanitized === null || sanitized === undefined || typeof sanitized === 'number' || typeof sanitized === 'boolean') {
    return sanitized;
  }
  try {
    const serialized = JSON.stringify(sanitized);
    if (typeof serialized === 'string' && serialized.length > maxSerializedChars) {
      const redacted = redactAcpErrorText(serialized);
      let budget = maxSerializedChars;
      let preview = truncateText(redacted, budget);
      while (budget > TRUNCATION_SUFFIX.length + 16 && JSON.stringify(preview).length > maxSerializedChars) {
        const overflow = JSON.stringify(preview).length - maxSerializedChars;
        budget = Math.max(TRUNCATION_SUFFIX.length + 16, budget - overflow);
        preview = truncateText(redacted, budget);
      }
      return preview;
    }
    return sanitized;
  } catch {
    return truncateText(redactAcpErrorText(String(sanitized)), maxSerializedChars);
  }
}

function collectCauseChain(error: unknown): unknown[] {
  const nodes: unknown[] = [];
  const seen = new WeakSet<object>();
  for (let current: unknown = error, depth = 0; current !== undefined && current !== null && depth < MAX_ACP_ERROR_CAUSE_DEPTH; depth += 1) {
    if (typeof current === 'object') {
      if (seen.has(current)) break;
      seen.add(current);
    }
    nodes.push(current);
    if (typeof current !== 'object') break;
    current = safeGet(current, 'cause');
  }
  return nodes;
}

function candidateErrorRecords(node: unknown): unknown[] {
  if (!node || typeof node !== 'object') return [];
  const list: unknown[] = [node];
  const acp = safeGet(node, 'acp');
  if (acp && typeof acp === 'object') list.push(acp);
  const nestedError = safeGet(node, 'error');
  if (nestedError && typeof nestedError === 'object') list.push(nestedError);
  return list;
}

function hasNonEmptyData(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') {
    try {
      return Object.keys(value).length > 0;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * 沿 error / acp / error / cause 链提取 JSON-RPC `error.data.details`（或结构化 `error.data`），
 * 自动做凭据脱敏与边界截断，供 `saveError(sessionId, message, details)` 持久化与诊断展示使用。
 */
export function extractAcpErrorDetails(error: unknown, options: SanitizeAcpErrorOptions = {}): unknown {
  if (!error || typeof error !== 'object') return undefined;
  const nodes = collectCauseChain(error);

  // 第一轮：优先提取显式 `data.details`
  for (const node of nodes) {
    for (const candidate of candidateErrorRecords(node)) {
      const data = safeGet(candidate, 'data');
      if (!isPlainOrRecordObject(data)) continue;
      const details = safeGet(data, 'details');
      if (typeof details === 'string') {
        const trimmed = details.trim();
        if (trimmed) return sanitizeAcpErrorDetails(trimmed, options);
      } else if (hasNonEmptyData(details)) {
        return sanitizeAcpErrorDetails(details, options);
      }
    }
  }

  // 第二轮：若没有 `data.details`，退化保留非空 `data`（如字符串或结构化 `{ message, code, ... }`）
  for (const node of nodes) {
    for (const candidate of candidateErrorRecords(node)) {
      const data = safeGet(candidate, 'data');
      if (typeof data === 'string') {
        const trimmed = data.trim();
        if (trimmed) return sanitizeAcpErrorDetails(trimmed, options);
      } else if (hasNonEmptyData(data)) {
        return sanitizeAcpErrorDetails(data, options);
      }
    }
  }

  return undefined;
}

function formatDetailsCandidate(value: unknown, maxChars = MAX_ACP_ERROR_TEXT_CHARS): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? truncateText(redactAcpErrorText(trimmed), maxChars) : undefined;
  }
  const sanitized = sanitizeAcpErrorDetails(value, { maxStringChars: maxChars, maxSerializedChars: maxChars });
  if (sanitized === undefined || sanitized === null) return undefined;
  if (typeof sanitized === 'string') {
    const trimmed = sanitized.trim();
    return trimmed ? truncateText(trimmed, maxChars) : undefined;
  }
  if (typeof sanitized === 'number' || typeof sanitized === 'boolean') return String(sanitized);
  if (isPlainOrRecordObject(sanitized)) {
    const nestedDetails = safeGet(sanitized, 'details');
    if (typeof nestedDetails === 'string' && nestedDetails.trim()) return truncateText(nestedDetails.trim(), maxChars);
    const nestedMessage = safeGet(sanitized, 'message');
    if (typeof nestedMessage === 'string' && nestedMessage.trim() && !isGenericInternalError(nestedMessage)) {
      return truncateText(nestedMessage.trim(), maxChars);
    }
    const nestedError = safeGet(sanitized, 'error');
    if (typeof nestedError === 'string' && nestedError.trim() && !isGenericInternalError(nestedError)) {
      return truncateText(nestedError.trim(), maxChars);
    }
    if (Object.keys(sanitized).length === 0) return undefined;
  }
  if (Array.isArray(sanitized) && sanitized.length === 0) return undefined;
  try {
    const json = JSON.stringify(sanitized);
    return json && json !== '{}' && json !== '[]' ? truncateText(redactAcpErrorText(json), maxChars) : undefined;
  } catch {
    return undefined;
  }
}

function extractMessageFromData(data: unknown): string | undefined {
  if (data === undefined || data === null) return undefined;
  if (typeof data === 'string') {
    const trimmed = data.trim();
    return trimmed ? truncateText(redactAcpErrorText(trimmed)) : undefined;
  }
  if (!isPlainOrRecordObject(data)) return undefined;
  const fromDetails = formatDetailsCandidate(safeGet(data, 'details'));
  if (fromDetails) return fromDetails;
  const dataMessage = safeGet(data, 'message');
  if (typeof dataMessage === 'string' && dataMessage.trim() && !isGenericInternalError(dataMessage)) {
    return truncateText(redactAcpErrorText(dataMessage.trim()));
  }
  const dataError = safeGet(data, 'error');
  if (typeof dataError === 'string' && dataError.trim() && !isGenericInternalError(dataError)) {
    return truncateText(redactAcpErrorText(dataError.trim()));
  }
  if (isPlainOrRecordObject(dataError)) {
    const nested = extractMessageFromData(dataError);
    if (nested) return nested;
  }
  return undefined;
}

/**
 * 把 ACP / JSON-RPC 错误翻译成能给人看的脱敏文本。
 *
 * JSON-RPC 的顶层 message 常常只是 "Internal error"，真正的原因在 `error.data.details`
 * （或 `error.acp.data.details`，例如 Codex 的 "Codex did not return any models" /
 * "thread xxx already has an active writer"）。这里沿 cause 链优先取 details，
 * 再退到非泛化的 message（"Internal error" / "Internal Server Error" 视为无信息）。
 */
export function describeAcpError(error: unknown): string {
  if (typeof error === 'string') {
    return truncateText(redactAcpErrorText(error));
  }
  if (error === null || error === undefined || typeof error !== 'object') {
    return String(error);
  }

  const nodes = collectCauseChain(error);

  // Pass 1: 优先从整条 cause / acp / error 链提取 `data.details` 或结构化 `data`
  for (const node of nodes) {
    for (const candidate of candidateErrorRecords(node)) {
      const fromData = extractMessageFromData(safeGet(candidate, 'data'));
      if (fromData) return fromData;
    }
  }

  // Pass 2: 回退到首个非泛化的 message（跳过裸 "Internal error" / "Internal Server Error"）
  for (const node of nodes) {
    for (const candidate of candidateErrorRecords(node)) {
      const ownMessage = candidate instanceof Error
        ? candidate.message
        : safeGet(candidate, 'message');
      if (typeof ownMessage === 'string' && ownMessage.trim() && !isGenericInternalError(ownMessage)) {
        return truncateText(redactAcpErrorText(ownMessage.trim()));
      }
    }
  }

  // Pass 3: 兜底返回原始 message 或安全序列化
  for (const node of nodes) {
    for (const candidate of candidateErrorRecords(node)) {
      const ownMessage = candidate instanceof Error
        ? candidate.message
        : safeGet(candidate, 'message');
      if (typeof ownMessage === 'string' && ownMessage.trim()) {
        return truncateText(redactAcpErrorText(ownMessage.trim()));
      }
    }
  }

  const fallback = formatDetailsCandidate(error);
  return fallback ?? String(error);
}
