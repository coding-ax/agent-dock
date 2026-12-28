import { createHash } from 'node:crypto';
import { isAgentStreamErrorText, isStandaloneIdleDiagnosticChunk, redactAsyncNoticeText, stripLeadingIdleDiagnosticLines } from '@agent-dock/agent-dock-shared';

export type AcpWireDirection = 'inbound' | 'outbound';

export type AcpIdleAsyncOutcome = 'failed' | 'completed' | 'update';

export type AcpIdleAsyncFlushReason = 'debounce' | 'terminal' | 'max_wait' | 'new_turn' | 'stop';

export interface AcpIdleAsyncToolSummary {
  id?: string;
  name: string;
  status: 'pending' | 'running' | 'completed' | 'failed';
  output?: string;
}

export interface AcpIdleAsyncUpdateData {
  acpSessionId: string;
  outcome: AcpIdleAsyncOutcome;
  reason: AcpIdleAsyncFlushReason;
  /** Coalesced & redacted assistant text chunks (may be empty if tool-only). */
  text: string;
  /** Concise single-line human summary for notifications and card headers (redacted). */
  summary: string;
  /** Extracted failure detail when outcome === 'failed' (redacted). */
  error?: string;
  /** Coalesced tool states observed during the idle window. */
  tools: AcpIdleAsyncToolSummary[];
  /** Stable content fingerprint for downstream deduplication. */
  fingerprint: string;
  chunkCount: number;
  firstReceivedAt: string;
  flushedAt: string;
}

export interface AcpIdleAsyncBridgeOptions {
  /** Quiet debounce window for chunked idle updates (default 1500ms). */
  debounceMs?: number;
  /** Hard upper bound before flushing continuous idle updates (default 15000ms). */
  maxWaitMs?: number;
  /** Callback invoked synchronously when a coalesced idle update is flushed. */
  onUpdate(data: AcpIdleAsyncUpdateData): void;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
}

const DEFAULT_IDLE_DEBOUNCE_MS = 1_500;
const DEFAULT_IDLE_MAX_WAIT_MS = 15_000;
const DEFAULT_RUNNING_TOOL_DEBOUNCE_MS = 4_000;
const MAX_TERMINAL_SETTLE_MS = 250;
const MAX_TEXT_BUFFER_CHARS = 16_000;
const MAX_TOOL_OUTPUT_CHARS = 2_000;
const MAX_SUMMARY_CHARS = 240;
const MAX_PENDING_NEW_SESSION_IDS = 32;

const TOOL_STATUS_MAP: Record<string, 'pending' | 'running' | 'completed' | 'failed'> = {
  pending: 'pending',
  in_progress: 'running',
  running: 'running',
  started: 'running',
  completed: 'completed',
  done: 'completed',
  success: 'completed',
  succeeded: 'completed',
  failed: 'failed',
  error: 'failed',
  cancelled: 'failed',
  canceled: 'failed',
  rejected: 'failed',
  aborted: 'failed'
};

/** 属于协议内务/元数据的 session/update 类型，空闲态收到一律静默忽略。 */
const IGNORED_IDLE_SESSION_UPDATES = new Set([
  'usage_update',
  'available_commands_update',
  'current_mode_update',
  'config_option_update',
  'session_info_update',
  'plan',
  'compaction_update',
  'compaction_summary_chunk',
  'user_message_chunk'
]);

const BACKGROUND_FAILURE_TEXT_PATTERNS: readonly RegExp[] = [
  /\b(?:background\s+(?:task|job|command|process|worker|build|render)|sub-?agent|async\s+(?:task|job))\b.{0,48}\b(?:failed|crashed|errored|timed?\s*out|aborted|killed|exited\s+with\s+(?:code|status)\s+[1-9]\d*)\b/i,
  /(?:后台[^\n。；;]{0,16}|子任务|异步任务)(?:失败|报错|异常|崩溃|超时|中止|退出码\s*[1-9]\d*)/,
  /\bexit(?:ed)?\s+(?:with\s+)?(?:code|status)\s+[1-9]\d*\b/i
];

const BACKGROUND_COMPLETION_TEXT_PATTERNS: readonly RegExp[] = [
  /\b(?:background\s+(?:task|job|command|process|worker|build|render)|sub-?agent|async\s+(?:task|job))\b.{0,48}\b(?:completed|finished|succeeded|done)\b/i,
  /(?:后台[^\n。；;]{0,16}|子任务|异步任务)(?:已完成|完成|执行成功|已结束)/
];

function isPlainRecord(value: unknown): value is Record<string, any> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function isCompactionBannerText(text: string): boolean {
  return text === 'Compacting...'
    || text === '\n\nCompacting completed.'
    || text.startsWith('\n\nCompacting failed')
    || text === 'Compacting failed'
    || text.startsWith('Compacting failed:');
}

function extractTextFromContent(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) {
      const piece = extractTextFromContent(item);
      if (piece) parts.push(piece);
    }
    return parts.join('\n');
  }
  if (!isPlainRecord(value)) return '';
  if (typeof value.text === 'string') return value.text;
  if (value.content !== undefined) return extractTextFromContent(value.content);
  if (value.type === 'diff' && typeof value.patch?.text === 'string') return value.patch.text;
  return '';
}

function extractToolOutputText(update: Record<string, any>): string | undefined {
  const fromContent = extractTextFromContent(update.content).trim();
  if (fromContent) return truncateOutput(fromContent);
  for (const candidate of [update.rawOutput, update.output, update.error]) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return truncateOutput(candidate.trim());
    }
    if (isPlainRecord(candidate)) {
      for (const key of ['message', 'stderr', 'stdout', 'output', 'detail', 'error'] as const) {
        if (typeof candidate[key] === 'string' && candidate[key].trim()) {
          return truncateOutput(candidate[key].trim());
        }
      }
    }
  }
  return undefined;
}

function truncateOutput(text: string): string {
  const redacted = redactAsyncNoticeText(text).trim();
  if (redacted.length <= MAX_TOOL_OUTPUT_CHARS) return redacted;
  return `${redacted.slice(0, MAX_TOOL_OUTPUT_CHARS - 1).trimEnd()}…`;
}

function compactSingleLine(text: string, maxChars = MAX_SUMMARY_CHARS): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, maxChars - 1).trimEnd()}…`;
}

function isTerminalToolStatus(status: AcpIdleAsyncToolSummary['status']): boolean {
  return status === 'completed' || status === 'failed';
}

interface PendingIdleBuffer {
  acpSessionId: string;
  textChunks: string[];
  textChars: number;
  tools: Map<string, AcpIdleAsyncToolSummary>;
  syntheticToolCounter: number;
  explicitError?: string;
  streamError?: string;
  chunkCount: number;
  firstReceivedAtMs: number;
}

/**
 * 监听 `acpx@0.27.4` `onAcpMessage` 只读线缆回调，专门捕获「回合结束后空闲态」的
 * ACP `session/update` 后台异步通知，并按 `params.sessionId` 严格隔离、防抖聚拢、
 * 脱敏与分类后向上层发出单条结构化 `idle_async_update` 事件。
 *
 * 核心不变量：
 * 1. 回合内（`inTurn === true`）一律跳过，绝不与 `sendTurn()` 事件流双发；
 * 2. 启动/重建/停机期间（`ready === false`）一律跳过，绝不把初始化握手噪声当异步通知；
 * 3. 严格校验 `params.sessionId === activeAcpSessionId`，异会话或畸形消息静默忽略、绝不抛异常；
 * 4. 遇到新回合开始（`flush('new_turn')`）或停机（`flush('stop')`）时同步无竞态 flush 并清理全部定时器，零泄漏。
 */
export class AcpIdleAsyncBridge {
  private readonly debounceMs: number;
  private readonly maxWaitMs: number;
  private readonly runningToolDebounceMs: number;
  private readonly terminalFlushMs: number;
  private readonly now: () => number;

  private ready = false;
  private inTurn = false;
  private activeAcpSessionId?: string;
  private readonly pendingNewSessionRequestIds = new Set<string>();
  private buffer?: PendingIdleBuffer;
  private quietTimer?: ReturnType<typeof setTimeout>;
  private maxWaitTimer?: ReturnType<typeof setTimeout>;

  constructor(private readonly options: AcpIdleAsyncBridgeOptions) {
    const customDebounce = typeof options.debounceMs === 'number' && Number.isFinite(options.debounceMs) && options.debounceMs >= 0
      ? Math.round(options.debounceMs)
      : undefined;
    this.debounceMs = customDebounce ?? DEFAULT_IDLE_DEBOUNCE_MS;
    this.maxWaitMs = typeof options.maxWaitMs === 'number' && Number.isFinite(options.maxWaitMs) && options.maxWaitMs > 0
      ? Math.max(this.debounceMs, Math.round(options.maxWaitMs))
      : (customDebounce !== undefined
          ? Math.max(this.debounceMs * 8, 400)
          : DEFAULT_IDLE_MAX_WAIT_MS);
    this.runningToolDebounceMs = customDebounce !== undefined
      ? Math.min(this.maxWaitMs, Math.max(this.debounceMs * 3, 120))
      : Math.min(this.maxWaitMs, DEFAULT_RUNNING_TOOL_DEBOUNCE_MS);
    this.terminalFlushMs = Math.min(this.debounceMs, MAX_TERMINAL_SETTLE_MS);
    this.now = options.now ?? (() => Date.now());
  }

  setReady(ready: boolean): void {
    this.ready = ready;
  }

  setInTurn(inTurn: boolean): void {
    this.inTurn = inTurn;
  }

  setActiveSessionId(sessionId: string | undefined): void {
    const trimmed = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (trimmed) this.activeAcpSessionId = trimmed;
  }

  getActiveSessionId(): string | undefined {
    return this.activeAcpSessionId;
  }

  hasPending(): boolean {
    if (!this.buffer) return false;
    if (this.buffer.tools.size > 0 || this.buffer.explicitError || this.buffer.streamError) return true;
    return stripLeadingIdleDiagnosticLines(this.buffer.textChunks.join('')).trim().length > 0;
  }

  /**
   * 接入 `createAcpRuntime({ onAcpMessage })` 的只读线缆入口。
   * 任何畸形载荷都必须吞掉并安全返回，绝不能向 acpx 线缆抛出未捕获异常。
   */
  observeWireMessage(direction: AcpWireDirection, message: unknown): void {
    try {
      if (!isPlainRecord(message)) return;

      if (direction === 'outbound') {
        const method = typeof message.method === 'string' ? message.method : '';
        if (method === 'session/new' && message.id !== undefined && message.id !== null) {
          if (this.pendingNewSessionRequestIds.size >= MAX_PENDING_NEW_SESSION_IDS) {
            this.pendingNewSessionRequestIds.clear();
          }
          this.pendingNewSessionRequestIds.add(String(message.id));
          return;
        }
        if (method === 'session/load' || method === 'session/resume' || method === 'session/prompt') {
          const sid = isPlainRecord(message.params) && typeof message.params.sessionId === 'string'
            ? message.params.sessionId.trim()
            : '';
          if (sid) this.activeAcpSessionId = sid;
        }
        return;
      }

      if (direction !== 'inbound') return;

      // 捕获 session/new 响应里返回的远端 acpSessionId，确保即使静默新建/重建会话也能精准归属。
      if (message.method === undefined && message.id !== undefined && message.id !== null) {
        const key = String(message.id);
        if (this.pendingNewSessionRequestIds.delete(key)) {
          const sid = isPlainRecord(message.result) && typeof message.result.sessionId === 'string'
            ? message.result.sessionId.trim()
            : '';
          if (sid) this.activeAcpSessionId = sid;
        }
        return;
      }

      if (message.method !== 'session/update') return;
      if (!this.ready || this.inTurn) return;

      const params = isPlainRecord(message.params) ? message.params : undefined;
      if (!params) return;
      const sessionId = typeof params.sessionId === 'string' ? params.sessionId.trim() : '';
      if (!sessionId || !this.activeAcpSessionId || sessionId !== this.activeAcpSessionId) return;

      const update = isPlainRecord(params.update) ? params.update : undefined;
      if (!update) return;
      const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate.trim() : '';
      if (!kind || IGNORED_IDLE_SESSION_UPDATES.has(kind)) return;

      this.ingestIdleUpdate(sessionId, kind, update);
    } catch {
      // 防御兜底：线缆观测器绝不向外抛异常影响 acpx 主链路
    }
  }

  private ingestIdleUpdate(sessionId: string, kind: string, update: Record<string, any>): void {
    if (kind === 'agent_thought_chunk' || kind === 'thinking') {
      // 不把内部思考正文拼进用户通知，但若当前已有待发送的异步内容，延长防抖窗口等待后续正文收口。
      if (this.buffer) this.scheduleQuietFlush();
      return;
    }

    if (kind === 'agent_message_chunk' || kind === 'agent_message' || kind === 'text') {
      const rawText = extractTextFromContent(update.content)
        || (typeof update.text === 'string' ? update.text : '')
        || (typeof update.message === 'string' ? update.message : '');
      if (!rawText || isCompactionBannerText(rawText) || isStandaloneIdleDiagnosticChunk(rawText)) return;
      const incomingText = (!this.buffer || this.buffer.textChars === 0) && /[\r\n]/.test(rawText)
        ? stripLeadingIdleDiagnosticLines(rawText)
        : rawText;
      if (!incomingText || !incomingText.trim() && (!this.buffer || this.buffer.textChars === 0)) return;
      const buf = this.ensureBuffer(sessionId);
      buf.chunkCount += 1;
      if (isAgentStreamErrorText(incomingText)) {
        buf.streamError = redactAsyncNoticeText(incomingText.trim());
      } else if (buf.textChars < MAX_TEXT_BUFFER_CHARS) {
        const remaining = MAX_TEXT_BUFFER_CHARS - buf.textChars;
        const slice = incomingText.length <= remaining ? incomingText : incomingText.slice(0, remaining);
        buf.textChunks.push(slice);
        buf.textChars += slice.length;
      }
      this.scheduleQuietFlush();
      return;
    }

    if (kind === 'tool_call' || kind === 'tool_call_update' || kind === 'tool_result') {
      const buf = this.ensureBuffer(sessionId);
      buf.chunkCount += 1;
      const rawId = typeof update.toolCallId === 'string' && update.toolCallId.trim()
        ? update.toolCallId.trim()
        : typeof update.id === 'string' && update.id.trim()
          ? update.id.trim()
          : undefined;
      const key = rawId ?? `anon-${++buf.syntheticToolCounter}`;
      const prev = buf.tools.get(key);
      const rawStatus = typeof update.status === 'string' ? update.status.trim().toLowerCase() : undefined;
      const mappedStatus = rawStatus ? TOOL_STATUS_MAP[rawStatus] : undefined;
      const incomingStatus = mappedStatus ?? (kind === 'tool_result' ? 'completed' : kind === 'tool_call' ? 'running' : undefined);
      // 终态防回退：工具已达 completed/failed 后，迟到的 running/pending 快照不得覆盖终态。
      const nextStatus: AcpIdleAsyncToolSummary['status'] = prev && isTerminalToolStatus(prev.status) && (!incomingStatus || !isTerminalToolStatus(incomingStatus))
        ? prev.status
        : (incomingStatus ?? prev?.status ?? 'running');
      const rawName = typeof update.title === 'string' && update.title.trim()
        ? update.title.trim()
        : typeof update.name === 'string' && update.name.trim()
          ? update.name.trim()
          : undefined;
      const name = redactAsyncNoticeText(rawName ?? prev?.name ?? '后台任务');
      const output = extractToolOutputText(update) ?? prev?.output;
      buf.tools.set(key, {
        ...(rawId ? { id: rawId } : {}),
        name,
        status: nextStatus,
        ...(output ? { output } : {})
      });
      this.scheduleQuietFlush();
      return;
    }

    if (kind === 'error') {
      const detail = (typeof update.message === 'string' && update.message.trim())
        || (isPlainRecord(update.error) && typeof update.error.message === 'string' && update.error.message.trim())
        || (typeof update.detail === 'string' && update.detail.trim())
        || '';
      if (!detail) return;
      const buf = this.ensureBuffer(sessionId);
      buf.chunkCount += 1;
      buf.explicitError = redactAsyncNoticeText(detail);
      this.scheduleQuietFlush();
    }
  }

  private ensureBuffer(sessionId: string): PendingIdleBuffer {
    if (!this.buffer || this.buffer.acpSessionId !== sessionId) {
      if (this.buffer) this.flush('debounce');
      this.buffer = {
        acpSessionId: sessionId,
        textChunks: [],
        textChars: 0,
        tools: new Map(),
        syntheticToolCounter: 0,
        chunkCount: 0,
        firstReceivedAtMs: this.now()
      };
      this.armMaxWaitTimer();
    }
    return this.buffer;
  }

  private armMaxWaitTimer(): void {
    if (this.maxWaitTimer) clearTimeout(this.maxWaitTimer);
    this.maxWaitTimer = setTimeout(() => {
      this.maxWaitTimer = undefined;
      this.flush('max_wait');
    }, this.maxWaitMs);
    this.maxWaitTimer.unref?.();
  }

  private scheduleQuietFlush(): void {
    if (!this.buffer) return;
    if (this.quietTimer) {
      clearTimeout(this.quietTimer);
      this.quietTimer = undefined;
    }

    const tools = [...this.buffer.tools.values()];
    const hasRunningTool = tools.some(tool => tool.status === 'pending' || tool.status === 'running');
    const hasTerminalFailure = Boolean(
      this.buffer.explicitError
      || this.buffer.streamError
      || tools.some(tool => tool.status === 'failed')
    );
    const hasText = this.buffer.textChars > 0
      && stripLeadingIdleDiagnosticLines(this.buffer.textChunks.join('')).trim().length > 0;

    let delayMs: number;
    let reason: AcpIdleAsyncFlushReason;
    if (hasTerminalFailure && !hasRunningTool) {
      // 终态失败且无在途工具：用短聚合窗口（<=250ms）快速落盘通知，同时把紧随其后的报错正文片并进同一条。
      delayMs = this.terminalFlushMs;
      reason = 'terminal';
    } else if (hasRunningTool && !hasText) {
      // 仅收到运行中工具且尚未有正文：适当拉长等待窗口，尽量等其自然收敛到 completed/failed 再一次性汇报。
      delayMs = this.runningToolDebounceMs;
      reason = 'debounce';
    } else {
      delayMs = this.debounceMs;
      reason = 'debounce';
    }

    if (delayMs <= 0) {
      this.flush(reason);
      return;
    }

    this.quietTimer = setTimeout(() => {
      this.quietTimer = undefined;
      this.flush(reason);
    }, delayMs);
    this.quietTimer.unref?.();
  }

  /**
   * 同步冲刷当前缓冲的空闲态异步更新（用于定时器到期、新回合开始前或 stop 停机前）。
   * 无论是否有待发送内容，都会先清空所有定时器，保证零竞态、零重入、零泄漏。
   */
  flush(reason: AcpIdleAsyncFlushReason = 'debounce'): void {
    this.clearTimers();
    const pending = this.buffer;
    this.buffer = undefined;
    if (!pending) return;

    const payload = this.buildPayload(pending, reason);
    if (!payload) return;

    try {
      this.options.onUpdate(payload);
    } catch {
      // 上游回调异常不得向上冒泡破坏 flush / stop / sendTurn 主流程
    }
  }

  /** 彻底清理定时器、缓冲区与会话追踪状态（停机调用）。 */
  dispose(): void {
    this.clearTimers();
    this.buffer = undefined;
    this.ready = false;
    this.inTurn = false;
    this.activeAcpSessionId = undefined;
    this.pendingNewSessionRequestIds.clear();
  }

  private clearTimers(): void {
    if (this.quietTimer) {
      clearTimeout(this.quietTimer);
      this.quietTimer = undefined;
    }
    if (this.maxWaitTimer) {
      clearTimeout(this.maxWaitTimer);
      this.maxWaitTimer = undefined;
    }
  }

  private buildPayload(pending: PendingIdleBuffer, reason: AcpIdleAsyncFlushReason): AcpIdleAsyncUpdateData | undefined {
    const rawText = stripLeadingIdleDiagnosticLines(pending.textChunks.join(''));
    const text = redactAsyncNoticeText(rawText).trim();
    const tools = [...pending.tools.values()];
    const failedTools = tools.filter(tool => tool.status === 'failed');
    const completedTools = tools.filter(tool => tool.status === 'completed');
    const explicitError = pending.explicitError || pending.streamError;

    // 仅收到无正文且无终态工具的瞬态运行信号时，不向用户推送无意义的空通知。
    if (!text && !explicitError && failedTools.length === 0 && completedTools.length === 0) {
      return undefined;
    }

    let outcome: AcpIdleAsyncOutcome;
    if (
      explicitError
      || failedTools.length > 0
      || (text && BACKGROUND_FAILURE_TEXT_PATTERNS.some(pattern => pattern.test(text)))
    ) {
      outcome = 'failed';
    } else if (
      completedTools.length > 0
      || (text && BACKGROUND_COMPLETION_TEXT_PATTERNS.some(pattern => pattern.test(text)))
    ) {
      outcome = 'completed';
    } else {
      outcome = 'update';
    }

    let error: string | undefined;
    if (outcome === 'failed') {
      if (explicitError) {
        error = compactSingleLine(explicitError, MAX_SUMMARY_CHARS);
      } else if (failedTools.length > 0) {
        const primary = failedTools[0]!;
        const detail = primary.output
          ? `${primary.name}：${primary.output}`
          : `${primary.name} 执行失败`;
        error = compactSingleLine(detail, MAX_SUMMARY_CHARS);
      } else if (text) {
        error = compactSingleLine(text, MAX_SUMMARY_CHARS);
      }
    }

    let summary: string;
    if (text) {
      summary = compactSingleLine(text, MAX_SUMMARY_CHARS);
    } else if (error) {
      summary = error;
    } else if (completedTools.length > 0) {
      const primary = completedTools[0]!;
      summary = compactSingleLine(
        primary.output ? `${primary.name} 已完成：${primary.output}` : `${primary.name} 已完成`,
        MAX_SUMMARY_CHARS
      );
    } else {
      summary = outcome === 'failed' ? '后台任务执行失败' : '后台任务状态更新';
    }

    const fingerprintSource = JSON.stringify({
      outcome,
      text,
      error: error ?? '',
      tools: tools.map(t => ({ id: t.id ?? '', name: t.name, status: t.status, output: t.output ?? '' }))
    });
    const fingerprint = createHash('sha256').update(fingerprintSource).digest('hex').slice(0, 24);
    const flushedAtMs = this.now();

    return {
      acpSessionId: pending.acpSessionId,
      outcome,
      reason,
      text,
      summary,
      ...(error ? { error } : {}),
      tools,
      fingerprint,
      chunkCount: pending.chunkCount,
      firstReceivedAt: new Date(pending.firstReceivedAtMs).toISOString(),
      flushedAt: new Date(flushedAtMs).toISOString()
    };
  }
}
