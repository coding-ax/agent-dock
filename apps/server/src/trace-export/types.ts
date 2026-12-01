import type {
  AgentConfig,
  AgentEvent,
  ConfigRepository,
  Session,
  SessionUsageDetail,
  SessionUsageTurn,
  TaskRecord,
  TurnRange
} from '@agent-dock/agent-dock-shared';

export const TRACE_EXPORT_SCHEMA_VERSION = '1.0.0';
export const TRACE_EXPORT_FORMAT_ID = 'agent-dock.trace';

export type TraceExportFormat = 'md' | 'json';
export type TraceExportScope = 'session' | 'task';
export type TraceExportLang = 'zh' | 'en';

export const TRACE_REDACTION_RULE_IDS = ['tokens', 'headers', 'urls', 'fields'] as const;
export type TraceRedactionRuleId = (typeof TRACE_REDACTION_RULE_IDS)[number];
export type TraceRedactionPolicy = 'default-strict' | 'custom' | 'none';

export interface TraceExportOptions {
  sessionId: string;
  scope?: TraceExportScope;
  taskId?: string;
  format?: TraceExportFormat;
  lang?: TraceExportLang;
  /** Whether to redact sensitive credentials before export. Defaults to `true`. */
  redact?: boolean;
  /** Optional subset of redaction rule categories when `redact !== false`. Defaults to all 4 categories. */
  redactRules?: readonly TraceRedactionRuleId[];
  /** Optional deterministic export clock (primarily for tests & reproducible snapshots). */
  now?: () => string;
  /** Bounded DB page size for streaming pagination. Defaults to 500. */
  pageSize?: number;
}

export interface TraceExportAgentMeta {
  id: string;
  name?: string;
  version?: string;
  protocol?: AgentConfig['protocol'];
  engine?: AgentConfig['engine'];
}

export interface TraceExportDataSource {
  getSession(sessionId: string): Promise<Session | undefined>;
  getAgent?(agentId: string): Promise<TraceExportAgentMeta | undefined>;
  getTasks(sessionId: string): Promise<TaskRecord[]>;
  getTurns(sessionId: string): Promise<TurnRange[]>;
  getEventPage(sessionId: string, after: number, limit: number): Promise<AgentEvent[]>;
  maxEventSequence(sessionId: string): Promise<number>;
  getSessionUsage?(sessionId: string): Promise<SessionUsageDetail | undefined>;
  getExtraSecrets?(): Promise<string[]>;
  config?: ConfigRepository;
  appVersion?: string;
}

export interface TraceExportAttachmentRef {
  kind: 'image' | 'file' | 'attachment';
  name?: string;
  path?: string;
  url?: string;
  mimeType?: string;
  size?: number;
  source: 'prompt' | 'event';
}

export interface TraceExportSessionSnapshot {
  id: string;
  title?: string;
  agentId: string;
  agentName?: string;
  agentVersion?: string;
  state: Session['state'];
  stateLabel: string;
  interruptIntent?: Session['interruptIntent'];
  interruptIntentLabel?: string;
  model?: string;
  reasoningEffort?: string;
  protocol?: Session['protocol'];
  engine?: Session['engine'];
  permissionMode?: Session['permissionMode'];
  source?: string;
  sourceId?: string;
  sshHost?: string;
  cwd: string;
  runId: string;
  createdAt: string;
  updatedAt: string;
  lastMessageAt?: string;
  archivedAt?: string;
  error?: string;
  systemPrompt?: string;
}

export interface TraceExportTaskSnapshot {
  id: string;
  index: number;
  status: string;
  statusLabel: string;
  origin?: string;
  createdAt: string;
  updatedAt: string;
  prompt: string;
  sentPrompt?: string;
  finalText?: string;
  attachments?: TraceExportAttachmentRef[];
  turnRange?: {
    startSequence: number;
    endSequence: number;
  };
  usage?: SessionUsageTurn;
}

export interface TraceExportEventRecord {
  id: string;
  sequence: number;
  endSequence?: number;
  mergedCount?: number;
  timestamp: string;
  endTimestamp?: string;
  type: AgentEvent['type'];
  taskId?: string;
  data: unknown;
  raw?: string;
  attachments?: TraceExportAttachmentRef[];
}

export interface TraceExportErrorDigest {
  sequence: number;
  timestamp: string;
  taskId?: string;
  code?: string;
  message: string;
}

export interface TraceExportSummary {
  taskCount: number;
  taskStatusCounts: Record<string, number>;
  rawEventCount: number;
  exportedEventCount: number;
  toolCallCount: number;
  failedToolCallCount: number;
  errorCount: number;
  redactionCount: number;
  redactionCountsByRule?: Partial<Record<TraceRedactionRuleId, number>>;
  errors: TraceExportErrorDigest[];
}

export interface TraceExportMetadata {
  scope: TraceExportScope;
  taskId?: string;
  lang: TraceExportLang;
  exportedAt: string;
  inProgress: boolean;
  cutoffAt?: string;
  cutoffNote?: string;
  snapshotMaxSequence: number;
  redacted: boolean;
  redactionPolicy: TraceRedactionPolicy;
  redactionRules: TraceRedactionRuleId[];
  warning: string;
  agentDockVersion?: string;
}

export interface TraceExportUsageSnapshot {
  totals?: SessionUsageDetail['totals'];
  turns?: SessionUsageTurn[];
}

export interface PreparedTraceExport {
  format: TraceExportFormat;
  lang: TraceExportLang;
  scope: TraceExportScope;
  taskId?: string;
  filename: string;
  contentType: string;
  schemaVersion: string;
  metadata: TraceExportMetadata;
  session: TraceExportSessionSnapshot;
  usage?: TraceExportUsageSnapshot;
  tasks: TraceExportTaskSnapshot[];
  stream(): AsyncGenerator<string>;
}

export function normalizeTraceExportFormat(raw?: string | null): TraceExportFormat | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const value = raw.trim().toLowerCase();
  if (value === 'md' || value === 'markdown') return 'md';
  if (value === 'json') return 'json';
  return undefined;
}

export function normalizeTraceExportScope(raw?: string | null): TraceExportScope | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const value = raw.trim().toLowerCase();
  if (value === 'session' || value === 'task') return value;
  return undefined;
}

export function normalizeTraceExportLang(raw?: string | null): TraceExportLang | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const value = raw.trim().toLowerCase();
  if (value === 'zh' || value === 'zh-cn' || value === 'zh_cn' || value.startsWith('zh-')) return 'zh';
  if (value === 'en' || value === 'en-us' || value === 'en_us' || value.startsWith('en-')) return 'en';
  return undefined;
}

export function normalizeTraceExportRedact(raw?: string | boolean | null): boolean | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw === 'boolean') return raw;
  const value = raw.trim().toLowerCase();
  if (value === 'true' || value === '1' || value === 'yes' || value === 'on') return true;
  if (value === 'false' || value === '0' || value === 'no' || value === 'off') return false;
  return undefined;
}

const REDACT_RULE_ALIASES: Record<string, TraceRedactionRuleId> = {
  tokens: 'tokens',
  token: 'tokens',
  apikeys: 'tokens',
  'api-keys': 'tokens',
  api_keys: 'tokens',
  headers: 'headers',
  header: 'headers',
  cookies: 'headers',
  cookie: 'headers',
  urls: 'urls',
  url: 'urls',
  keys: 'urls',
  urls_and_keys: 'urls',
  'urls-and-keys': 'urls',
  private_keys: 'urls',
  'private-keys': 'urls',
  fields: 'fields',
  field: 'fields',
  secrets: 'fields',
  env: 'fields',
  sensitive_fields: 'fields',
  'sensitive-fields': 'fields'
};

export function normalizeTraceExportRedactRules(
  raw?: string | readonly string[] | null
): TraceRedactionRuleId[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  const parts = Array.isArray(raw)
    ? raw.flatMap(item => String(item).split(','))
    : String(raw).split(',');
  const tokens = parts.map(part => part.trim().toLowerCase()).filter(Boolean);
  if (!tokens.length) return [];

  const selected = new Set<TraceRedactionRuleId>();
  let sawNone = false;
  for (const token of tokens) {
    if (token === 'all') {
      for (const rule of TRACE_REDACTION_RULE_IDS) selected.add(rule);
      continue;
    }
    if (token === 'none') {
      sawNone = true;
      continue;
    }
    const mapped = REDACT_RULE_ALIASES[token];
    if (!mapped) return undefined;
    selected.add(mapped);
  }
  if (sawNone && selected.size > 0) return undefined;
  return TRACE_REDACTION_RULE_IDS.filter(rule => selected.has(rule));
}

export function resolveEffectiveRedaction(input: {
  redact?: boolean;
  redactRules?: readonly TraceRedactionRuleId[];
}): {
  redacted: boolean;
  policy: TraceRedactionPolicy;
  rules: TraceRedactionRuleId[];
} {
  if (input.redact === false) {
    return { redacted: false, policy: 'none', rules: [] };
  }
  const sourceRules = input.redactRules === undefined
    ? [...TRACE_REDACTION_RULE_IDS]
    : TRACE_REDACTION_RULE_IDS.filter(rule => input.redactRules!.includes(rule));
  if (!sourceRules.length) {
    return { redacted: false, policy: 'none', rules: [] };
  }
  const isAll = sourceRules.length === TRACE_REDACTION_RULE_IDS.length;
  return {
    redacted: true,
    policy: isAll ? 'default-strict' : 'custom',
    rules: sourceRules
  };
}

function sanitizeFilenamePart(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64) || 'unknown';
}

function formatFilenameTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'snapshot';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
}

export function buildTraceExportFilename(input: {
  sessionId: string;
  scope: TraceExportScope;
  taskId?: string;
  format: TraceExportFormat;
  exportedAt: string;
  redacted?: boolean;
}): string {
  const ext = input.format === 'json' ? 'json' : 'md';
  const safeSession = sanitizeFilenamePart(input.sessionId);
  const stamp = formatFilenameTimestamp(input.exportedAt);
  const rawSuffix = input.redacted === false ? '-raw' : '';
  if (input.scope === 'task' && input.taskId) {
    const safeTask = sanitizeFilenamePart(input.taskId);
    return `agent-dock-trace-${safeSession}-${safeTask}${rawSuffix}-${stamp}.${ext}`;
  }
  return `agent-dock-trace-${safeSession}${rawSuffix}-${stamp}.${ext}`;
}
