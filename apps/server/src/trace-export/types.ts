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

export interface TraceExportOptions {
  sessionId: string;
  scope?: TraceExportScope;
  taskId?: string;
  format?: TraceExportFormat;
  lang?: TraceExportLang;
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
  redacted: true;
  redactionPolicy: 'default-strict';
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
}): string {
  const ext = input.format === 'json' ? 'json' : 'md';
  const safeSession = sanitizeFilenamePart(input.sessionId);
  const stamp = formatFilenameTimestamp(input.exportedAt);
  if (input.scope === 'task' && input.taskId) {
    const safeTask = sanitizeFilenamePart(input.taskId);
    return `agent-dock-trace-${safeSession}-${safeTask}-${stamp}.${ext}`;
  }
  return `agent-dock-trace-${safeSession}-${stamp}.${ext}`;
}
