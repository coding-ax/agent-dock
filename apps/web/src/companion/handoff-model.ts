import { formatModelDisplayId, type Locale } from '@agent-dock/agent-dock-shared';
import type { Agent, AssistantTask, Session } from '../api';
import { bi, getCurrentLocale } from '../i18n';
import { resolveModelBrand, resolveModelVendor } from '../model-vendor';
import { isTerminalToolStatus, toolCommand, type TimelineActivityGroup, type TimelineEvent } from '../timeline';
import { resolveTaskWaitingMs, taskDisplayTitle, type SupervisionItem } from './companion-model';

/**
 * Agent 派出便签交接动效与灵动督办（v5 精密光学体系）的纯逻辑模型。
 *
 * 职责：
 * 1. 从时间线工具调用事件中识别 `agent-dock task start / plan / review --verdict rework / append` 并提取真实任务与目标信息；
 * 2. 结合实时 `AssistantTask` / `Session` 状态推导诚实的生命周期态（无虚构百分比进度条）；
 * 3. 严格区分「实时新派发」与「历史会话回放」，历史消息绝不重复狂放派出动画；
 * 4. 清洗督办摘要中的内部协议黑话与 ID，按优先级对多任务并发督办排序。
 */

export type HandoffCardState =
  | 'waiting'
  | 'dispatching'
  | 'running'
  | 'needs'
  | 'review'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'rework';

export type HandoffAnimKind =
  | 'forward'
  | 'rework'
  | 'return-success'
  | 'return-needs'
  | 'return-failed'
  | 'approve-sweep';

export type HandoffBrandTone = 'kitten' | 'claude' | 'gemini' | 'openai' | 'default';

export interface HandoffActorIdentity {
  kind: 'kitten' | 'agent';
  name: string;
  agentId?: string;
  model?: string;
  modelLabel?: string;
  brandTone: HandoffBrandTone;
}

export type DispatchToolAction = 'start' | 'plan' | 'rework' | 'append';

export interface ParsedDispatchCall {
  eventId: string;
  toolCallId?: string;
  action: DispatchToolAction;
  taskId?: string;
  title?: string;
  targetSessionId?: string;
  targetAgentId?: string;
  targetModel?: string;
  doneWhen: string[];
  notes?: string;
  reworkNote?: string;
  timestamp: string;
  startedAt?: string;
  completedAt?: string;
  terminal: boolean;
  failed: boolean;
  command: string;
  outputText?: string;
}

const FAILED_TOOL_STATUSES = new Set(['failed', 'error', 'cancelled', 'canceled', 'rejected', 'aborted']);
const LIVE_CARD_STATES = new Set<HandoffCardState>(['dispatching', 'running', 'rework', 'needs', 'review']);
const RUNNING_SESSION_STATES = new Set(['starting', 'thinking', 'running_tool', 'interrupting']);

/** 记录本浏览器生命周期内已播放过一次性发射/回传动效的键，防止滚动虚拟化或重挂载重复狂闪。 */
const playedHandoffAnimations = new Set<string>();

export function hasPlayedHandoffAnimation(key: string): boolean {
  return playedHandoffAnimations.has(key);
}

export function markHandoffAnimationPlayed(key: string): void {
  if (playedHandoffAnimations.size > 500) {
    const first = playedHandoffAnimations.values().next().value;
    if (first !== undefined) playedHandoffAnimations.delete(first);
  }
  playedHandoffAnimations.add(key);
}

export function resetPlayedHandoffAnimationsForTest(): void {
  playedHandoffAnimations.clear();
}

/**
 * 工程护栏：严格区分「实时新派发」与「历史会话回放」。
 * 仅当事件非历史回放、尚未播放过该 key 且处于可播报态时，才允许触发一次性光束/声呐发射动效。
 */
export function shouldPlayHandoffLaunchAnimation(input: {
  key: string;
  replay: boolean;
  state: HandoffCardState;
  terminalTool?: boolean;
  alreadyPlayed?: boolean;
}): boolean {
  if (input.replay) return false;
  if (input.alreadyPlayed ?? playedHandoffAnimations.has(input.key)) return false;
  if (input.state === 'succeeded' || input.state === 'cancelled') return false;
  if (input.state === 'failed' && input.terminalTool) return false;
  return true;
}

export function isHandoffCardLive(state: HandoffCardState): boolean {
  return LIVE_CARD_STATES.has(state);
}

/** 语义化厂商轨道色映射（全部落到全站主题 Token，零硬编码十六进制）。 */
export function resolveActorBrandTone(input: {
  isKitten?: boolean;
  agentId?: string;
  model?: string;
  modelName?: string;
}): HandoffBrandTone {
  if (input.isKitten) return 'kitten';
  const vendor = resolveModelVendor(input.model, input.modelName, input.agentId);
  if (vendor === 'anthropic') return 'claude';
  if (vendor === 'google') return 'gemini';
  if (vendor === 'openai') return 'openai';
  const brand = resolveModelBrand(input.model, input.modelName, input.agentId);
  if (brand === 'claude' || brand === 'anthropic') return 'claude';
  if (brand === 'gemini' || brand === 'gemma') return 'gemini';
  if (brand === 'openai') return 'openai';
  return 'default';
}

export function buildActorIdentity(input: {
  isKitten?: boolean;
  kittenName?: string;
  agentId?: string;
  agentName?: string;
  model?: string;
  agents?: readonly Agent[];
  locale?: Locale;
}): HandoffActorIdentity {
  const locale = input.locale ?? getCurrentLocale();
  if (input.isKitten) {
    return {
      kind: 'kitten',
      name: input.kittenName?.trim() || bi('小猫', 'Companion', locale),
      agentId: input.agentId,
      model: input.model,
      modelLabel: input.model ? formatModelDisplayId(input.model) : undefined,
      brandTone: 'kitten'
    };
  }
  const matchedAgent = input.agentId
    ? input.agents?.find(item => item.id === input.agentId)
    : undefined;
  const fallbackName = matchedAgent?.name
    ?? input.agentName?.trim()
    ?? formatAgentShortName(input.agentId)
    ?? bi('侧边 Agent', 'Side Agent', locale);
  const fullModelLabel = input.model ? formatModelDisplayId(input.model) : undefined;
  const modelLabel = compactModelBadgeLabel(fullModelLabel, fallbackName);
  return {
    kind: 'agent',
    name: fallbackName,
    agentId: input.agentId,
    model: input.model,
    modelLabel,
    brandTone: resolveActorBrandTone({
      isKitten: false,
      agentId: input.agentId ?? matchedAgent?.id,
      model: input.model,
      modelName: fullModelLabel
    })
  };
}

function compactModelBadgeLabel(modelLabel: string | undefined, actorName: string): string | undefined {
  if (!modelLabel) return undefined;
  const trimmed = modelLabel.trim();
  if (!trimmed) return undefined;
  const lowerActor = actorName.toLowerCase();
  if (lowerActor.includes('claude') && /^claude-/i.test(trimmed)) {
    return trimmed.replace(/^claude-/i, '');
  }
  if (lowerActor.includes('gemini') && /^gemini-/i.test(trimmed)) {
    return trimmed.replace(/^gemini-/i, '');
  }
  if (lowerActor.includes('codex') && /-codex$/i.test(trimmed)) {
    return trimmed.replace(/-codex$/i, '');
  }
  return trimmed;
}

function formatAgentShortName(agentId: string | undefined): string | undefined {
  const raw = agentId?.trim();
  if (!raw) return undefined;
  const key = raw.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (key === 'claude' || key === 'claudecode') return 'Claude';
  if (key === 'codex') return 'Codex';
  if (key === 'gemini' || key === 'geminicli') return 'Gemini';
  if (key === 'antigravity' || key === 'agy' || key === 'antigravitycli' || key === 'agycli') return 'Antigravity';
  if (key === 'cursor' || key === 'cursoragent') return 'Cursor';
  if (key === 'deepseek' || key === 'deepseekharness') return 'DeepSeek';
  if (key === 'qwen' || key === 'qwencode') return 'Qwen';
  if (key === 'kimi' || key === 'kimicli') return 'Kimi';
  if (key === 'opencode') return 'OpenCode';
  return raw;
}

/** 提取命令行标志值：兼容 `--flag "a b"`、`--flag 'a b'`、`--flag=val` 与转义引号。 */
function extractFlagValue(command: string, flagName: string): string | undefined {
  const re = new RegExp(`--${flagName}(?:=|\\s+)(?:"((?:[^"\\\\]|\\\\.)*)"|'([^']*)'|([^\\s"']+))`);
  const match = command.match(re);
  const raw = match?.[1] ?? match?.[2] ?? match?.[3];
  return raw?.replace(/\\(["\\])/g, '$1').trim() || undefined;
}

/** 提取可重复标志的全部值（例如多条 `--done-when "..."`）。 */
function extractAllFlagValues(command: string, flagName: string): string[] {
  const re = new RegExp(`--${flagName}(?:=|\\s+)(?:"((?:[^"\\\\]|\\\\.)*)"|'([^']*)'|([^\\s"']+))`, 'g');
  const results: string[] = [];
  for (const match of command.matchAll(re)) {
    const raw = match[1] ?? match[2] ?? match[3];
    const clean = raw?.replace(/\\(["\\])/g, '$1').trim();
    if (clean) results.push(clean);
  }
  return results;
}

function extractToolOutputText(output: unknown): string | undefined {
  if (typeof output === 'string') return output.trim() || undefined;
  if (!output || typeof output !== 'object') return undefined;
  const rec = output as Record<string, unknown>;
  for (const key of ['stdout', 'output', 'text', 'content', 'message']) {
    const val = rec[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  if (Array.isArray(rec.content)) {
    const joined = rec.content
      .map(part => (part && typeof part === 'object' && typeof (part as Record<string, unknown>).text === 'string')
        ? (part as Record<string, unknown>).text as string
        : '')
      .filter(Boolean)
      .join('\n')
      .trim();
    if (joined) return joined;
  }
  return undefined;
}

function parseTaskFromOutput(outputText: string | undefined): {
  taskId?: string;
  title?: string;
  sessionId?: string;
  agentId?: string;
  model?: string;
} {
  if (!outputText) return {};
  const trimmed = outputText.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as { task?: Record<string, unknown> } & Record<string, unknown>;
      const task = parsed.task && typeof parsed.task === 'object' ? parsed.task : parsed;
      const id = typeof task.id === 'string' && task.id.startsWith('atask_') ? task.id : undefined;
      const title = typeof task.stageTitle === 'string' && task.stageTitle.trim()
        ? task.stageTitle.trim()
        : (typeof task.title === 'string' ? task.title.trim() : undefined);
      const sessionId = typeof task.sessionId === 'string' ? task.sessionId.trim() : undefined;
      const agentId = typeof task.agentId === 'string' ? task.agentId.trim() : undefined;
      const model = typeof task.model === 'string' ? task.model.trim() : undefined;
      return { taskId: id, title, sessionId, agentId, model };
    } catch {
      // Fallback to human-formatted output parsing below
    }
  }
  const taskIdMatch = trimmed.match(/\b(atask_[a-zA-Z0-9_-]+)\b/);
  const sessionIdMatch = trimmed.match(/会话：(\S+)/) ?? trimmed.match(/\b(ses_[a-zA-Z0-9_-]+)\b/);
  const agentMatch = trimmed.match(/Agent：([^\s]+)/);
  const modelMatch = trimmed.match(/模型：([^\s]+)/);
  let title: string | undefined;
  if (taskIdMatch) {
    const titleLine = trimmed.split('\n').find(line => line.includes(taskIdMatch[1]!));
    if (titleLine) {
      const afterId = titleLine.slice(titleLine.indexOf(taskIdMatch[1]!) + taskIdMatch[1]!.length).trim();
      const cleaned = afterId.replace(/^「([^」]+)」.*/, '$1').trim();
      if (cleaned && !cleaned.startsWith('[')) title = cleaned;
    }
  }
  const rawAgent = agentMatch?.[1]?.trim();
  const agentId = rawAgent && !rawAgent.includes('继承') ? rawAgent : undefined;
  return {
    taskId: taskIdMatch?.[1],
    title,
    sessionId: sessionIdMatch?.[1],
    agentId,
    model: modelMatch?.[1]?.trim()
  };
}

/**
 * 识别时间线中的「派出便签 / 计划便签 / 打回返工 / 追加指令」工具调用事件。
 * 返回 null 表示普通工具调用，继续沿用常规 ToolsStep/ToolCard 呈现。
 */
export function parseDispatchToolEvent(event: TimelineEvent): ParsedDispatchCall | null {
  if (event.type !== 'tool_call' && event.type !== 'tool_result') return null;
  const command = toolCommand(event.data.input)
    ?? (typeof event.data.input === 'string' ? event.data.input.trim() : undefined);
  if (!command) return null;
  if (/(?:^|\s)(?:--help|-h)(?:\s|$)/.test(command)) return null;

  const cmdMatch = command.match(/(?:^|[\s;&|(])agent-dock\s+task\s+(start|plan|review|append)\b/);
  if (!cmdMatch) return null;

  const sub = cmdMatch[1] as 'start' | 'plan' | 'review' | 'append';
  let action: DispatchToolAction | null = null;
  if (sub === 'start') action = 'start';
  else if (sub === 'plan') action = 'plan';
  else if (sub === 'append') action = 'append';
  else if (sub === 'review') {
    const verdict = extractFlagValue(command, 'verdict');
    if (verdict === 'rework') action = 'rework';
    else return null;
  }
  if (!action) return null;

  const rest = command.slice((cmdMatch.index ?? 0) + cmdMatch[0].length);
  const positionalMatch = rest.match(/^\s+(?:"([^"]+)"|'([^']+)'|([^\s-][^\s]*))/);
  const positional = positionalMatch?.[1] ?? positionalMatch?.[2] ?? positionalMatch?.[3];
  const positionalTaskId = positional && positional.startsWith('atask_') ? positional : undefined;

  const outputText = extractToolOutputText(event.data.output);
  const fromOutput = parseTaskFromOutput(outputText);

  const title = extractFlagValue(command, 'title') ?? extractFlagValue(command, 'stage') ?? fromOutput.title;
  const targetAgentId = extractFlagValue(command, 'agent') ?? fromOutput.agentId;
  const targetModel = extractFlagValue(command, 'model') ?? fromOutput.model;
  const doneWhen = extractAllFlagValues(command, 'done-when');
  const notes = extractFlagValue(command, 'notes');
  const reworkNote = action === 'rework'
    ? extractFlagValue(command, 'note')
    : action === 'append'
      ? extractFlagValue(command, 'text')
      : undefined;

  const statusRaw = typeof event.data.status === 'string' ? event.data.status.trim().toLowerCase() : '';
  const terminal = isTerminalToolStatus(event.data.status) || event.type === 'tool_result';
  const failed = FAILED_TOOL_STATUSES.has(statusRaw);
  const rawCallId = (typeof event.data.id === 'string' && event.data.id.trim())
    || (typeof event.data.toolCallId === 'string' && event.data.toolCallId.trim())
    || (typeof event.data.callId === 'string' && event.data.callId.trim())
    || undefined;

  return {
    eventId: event.id,
    toolCallId: rawCallId,
    action,
    taskId: positionalTaskId ?? fromOutput.taskId,
    title,
    targetSessionId: fromOutput.sessionId,
    targetAgentId,
    targetModel,
    doneWhen,
    notes,
    reworkNote,
    timestamp: event.timestamp,
    startedAt: typeof event.data.startedAt === 'string' ? event.data.startedAt : event.timestamp,
    completedAt: typeof event.data.completedAt === 'string' ? event.data.completedAt : undefined,
    terminal,
    failed,
    command,
    outputText
  };
}

/** 从一轮活动分组中提取去重后的派活/交接事件列表（供收口态长期留存与进行中实时渲染）。 */
export function extractDispatchCallsFromGroups(groups: readonly TimelineActivityGroup[]): ParsedDispatchCall[] {
  const calls: ParsedDispatchCall[] = [];
  const indexByKey = new Map<string, number>();

  const registerKeys = (call: ParsedDispatchCall, idx: number) => {
    if (call.toolCallId) indexByKey.set(`call:${call.toolCallId}`, idx);
    if (call.taskId) indexByKey.set(`task:${call.action}:${call.taskId}`, idx);
    indexByKey.set(`cmd:${call.action}:${call.command.trim()}`, idx);
    indexByKey.set(`ev:${call.eventId}`, idx);
  };

  for (const group of groups) {
    for (const event of group.events) {
      const parsed = parseDispatchToolEvent(event);
      if (!parsed) continue;
      const candidateKeys = [
        parsed.toolCallId ? `call:${parsed.toolCallId}` : null,
        parsed.taskId ? `task:${parsed.action}:${parsed.taskId}` : null,
        `cmd:${parsed.action}:${parsed.command.trim()}`,
        `ev:${parsed.eventId}`
      ].filter((key): key is string => Boolean(key));

      let existingIdx: number | undefined;
      for (const key of candidateKeys) {
        const found = indexByKey.get(key);
        if (found !== undefined) {
          existingIdx = found;
          break;
        }
      }

      if (existingIdx !== undefined) {
        const prev = calls[existingIdx]!;
        const merged: ParsedDispatchCall = {
          ...prev,
          ...parsed,
          toolCallId: parsed.toolCallId ?? prev.toolCallId,
          taskId: parsed.taskId ?? prev.taskId,
          title: parsed.title ?? prev.title,
          targetSessionId: parsed.targetSessionId ?? prev.targetSessionId,
          targetAgentId: parsed.targetAgentId ?? prev.targetAgentId,
          targetModel: parsed.targetModel ?? prev.targetModel,
          doneWhen: parsed.doneWhen.length > 0 ? parsed.doneWhen : prev.doneWhen,
          notes: parsed.notes ?? prev.notes,
          reworkNote: parsed.reworkNote ?? prev.reworkNote,
          startedAt: prev.startedAt ?? parsed.startedAt,
          completedAt: parsed.completedAt ?? prev.completedAt,
          terminal: prev.terminal || parsed.terminal,
          failed: parsed.failed || prev.failed,
          outputText: parsed.outputText ?? prev.outputText
        };
        calls[existingIdx] = merged;
        registerKeys(merged, existingIdx);
      } else {
        const idx = calls.length;
        calls.push(parsed);
        registerKeys(parsed, idx);
      }
    }
  }
  return calls;
}

/**
 * 推导交接卡片的真实生命周期状态（无假进度条，完全以真实任务/工具/会话状态为单一真源）。
 */
export function resolveDispatchCardState(input: {
  dispatch: ParsedDispatchCall;
  task?: AssistantTask;
  targetSession?: Session;
  turnOngoing: boolean;
  justLaunched?: boolean;
}): HandoffCardState {
  const { dispatch, task, targetSession, turnOngoing, justLaunched } = input;
  if (dispatch.failed) return 'failed';
  if (!dispatch.terminal && turnOngoing) return 'dispatching';

  if (task) {
    const unresumedStop = (task.stopCount ?? 0) > (task.resumedStopCount ?? 0);
    if (task.state === 'closed') {
      return task.outcome === 'cancelled' ? 'cancelled' : 'succeeded';
    }
    if (task.plan) return 'waiting';
    if (unresumedStop && (task.lastStopReason === 'failed' || task.lastStopReason === 'timeout')) {
      return 'failed';
    }
    if (unresumedStop && task.lastStopReason === 'user_stopped') {
      return 'cancelled';
    }
    if (task.state === 'needs_user') {
      return task.lastStopReason === 'failed' || task.lastStopReason === 'timeout' ? 'failed' : 'needs';
    }
    if (task.state === 'review') return 'review';
    if (justLaunched) return 'dispatching';
    if (dispatch.action === 'rework' || task.round > 0) return 'rework';
    if (targetSession?.state === 'failed') return 'failed';
    if (targetSession?.state === 'waiting_for_permission') return 'needs';
    return 'running';
  }

  // 尚未在 assistant-state 匹配到（例如老会话已归档或刚派出的首帧）
  if (dispatch.action === 'plan') return 'waiting';
  if (justLaunched) return 'dispatching';
  if (dispatch.action === 'rework') return 'rework';
  if (targetSession?.state === 'failed') return 'failed';
  if (targetSession && RUNNING_SESSION_STATES.has(targetSession.state)) return 'running';
  if (!turnOngoing && dispatch.terminal) return 'succeeded';
  return 'running';
}

/** 将督办信号 kind + 真实任务态映射到统一的 v5 光学卡片状态。 */
export function resolveSupervisionCardState(kind: string, task?: AssistantTask): HandoffCardState {
  if (task) {
    if (task.state === 'closed') return task.outcome === 'cancelled' ? 'cancelled' : 'succeeded';
    if (task.plan) return 'waiting';
    if (task.state === 'running') return task.round > 0 ? 'rework' : 'running';
    if (task.state === 'review') return 'review';
    if (task.state === 'needs_user') {
      if (kind === 'failed' || task.lastStopReason === 'failed' || task.lastStopReason === 'timeout') return 'failed';
      return 'needs';
    }
  }
  switch (kind) {
    case 'review':
    case 'adopted':
      return 'review';
    case 'needs_you':
    case 'stale_waiting':
      return 'needs';
    case 'failed':
      return 'failed';
    case 'interrupted':
      return 'rework';
    case 'user_stopped':
      return 'cancelled';
    default:
      return 'review';
  }
}

/** 并发督办优先级排序：待拍板(0) > 异常(1) > 待验收(2) > 返工/接管(3) > 已停止/已处理(4)。 */
export function supervisionPriorityRank(kind: string, resolved: boolean): number {
  if (resolved) return 5;
  switch (kind) {
    case 'needs_you':
    case 'stale_waiting':
      return 0;
    case 'failed':
      return 1;
    case 'review':
    case 'adopted':
      return 2;
    case 'interrupted':
      return 3;
    case 'user_stopped':
      return 4;
    default:
      return 3;
  }
}

export function sortSupervisionItemsByPriority<T extends SupervisionItem>(
  items: readonly T[],
  isResolved: (item: T) => boolean
): T[] {
  return [...items].sort((left, right) => {
    const rankDiff = supervisionPriorityRank(left.kind, isResolved(left))
      - supervisionPriorityRank(right.kind, isResolved(right));
    return rankDiff;
  });
}

/**
 * 面向普通用户的摘要清洗：剔除内部任务 ID（atask_*）、会话 ID（ses_*）、协议前缀与 XML 标签，
 * 说人话、零黑话。
 */
export function sanitizeHumanSummary(raw: string | undefined): string {
  if (!raw) return '';
  return raw
    .replace(/<agentdock-[a-z-]+[^>]*>[\s\S]*?<\/agentdock-[a-z-]+>/gi, '')
    .replace(/<agentdock-[a-z-]+[^>]*>/gi, '')
    .replace(/（\s*atask_[^）]+）/g, '')
    .replace(/\(\s*atask_[^)]+\)/g, '')
    .replace(/\batask_[a-zA-Z0-9_-]+\b/g, '')
    .replace(/\bses_[a-zA-Z0-9_-]+\b/g, '')
    .replace(/\b(?:daemon|ACPX|JSONL|PTY|SQLite)\b/gi, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/^\s*[·：:,-]+\s*/, '')
    .trim();
}

/** 诚实耗时格式化：mm:ss 或 h:mm:ss，无虚构进度。 */
export function formatDurationClock(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return '';
  const totalSec = Math.floor(ms / 1000);
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** 计算卡片当前诚实已耗时（毫秒）。 */
export function resolveHandoffElapsedMs(input: {
  task?: AssistantTask;
  startedAt?: string;
  completedAt?: string;
  state: HandoffCardState;
  now?: number;
}): number | undefined {
  const now = input.now ?? Date.now();
  const { task, state } = input;
  if (task) {
    if (state === 'needs' || state === 'waiting') {
      const waitMs = resolveTaskWaitingMs(task, now);
      if (waitMs !== undefined) return waitMs;
    }
    const baseActive = typeof task.activeMs === 'number' && Number.isFinite(task.activeMs) ? task.activeMs : 0;
    if (state === 'running' || state === 'rework' || state === 'dispatching') {
      const runStart = task.runStartedAt ?? task.startedAt ?? task.createdAt;
      const parsed = Date.parse(runStart);
      if (Number.isFinite(parsed)) {
        return Math.max(0, baseActive + Math.max(0, now - parsed));
      }
    }
    if (baseActive > 0) return baseActive;
    const startMs = Date.parse(task.startedAt ?? task.createdAt);
    const endIso = task.closedAt ?? task.completedAt ?? task.lastStoppedAt ?? task.updatedAt;
    const endMs = (state === 'running' || state === 'rework' || state === 'dispatching') ? now : Date.parse(endIso);
    if (Number.isFinite(startMs) && Number.isFinite(endMs)) {
      return Math.max(0, endMs - startMs);
    }
  }
  if (input.startedAt) {
    const startMs = Date.parse(input.startedAt);
    const endMs = input.completedAt ? Date.parse(input.completedAt) : (isHandoffCardLive(state) ? now : Number.NaN);
    if (Number.isFinite(startMs) && Number.isFinite(endMs)) {
      return Math.max(0, endMs - startMs);
    }
  }
  return undefined;
}

export function handoffStateLabel(state: HandoffCardState, locale: Locale = getCurrentLocale()): string {
  switch (state) {
    case 'waiting': return bi('待开工', 'Queued', locale);
    case 'dispatching': return bi('交接发射', 'Dispatching', locale);
    case 'running': return bi('执行中', 'Running', locale);
    case 'needs': return bi('待拍板', 'Needs Input', locale);
    case 'review': return bi('待验收', 'In Review', locale);
    case 'succeeded': return bi('已验收', 'Accepted', locale);
    case 'failed': return bi('执行异常', 'Failed', locale);
    case 'cancelled': return bi('已取消', 'Cancelled', locale);
    case 'rework': return bi('返工中', 'Reworking', locale);
  }
}

export function handoffPayloadTag(anim: HandoffAnimKind | null, locale: Locale = getCurrentLocale()): string {
  switch (anim) {
    case 'forward': return bi('指令', 'Brief', locale);
    case 'rework': return bi('返工', 'Rework', locale);
    case 'return-success': return bi('成果', 'Done', locale);
    case 'return-needs': return bi('拍板', 'Ask', locale);
    case 'return-failed': return bi('异常', 'Error', locale);
    default: return '';
  }
}

export function liveSessionActionCopy(input: {
  state: HandoffCardState;
  targetName: string;
  targetSessionState?: string;
  task?: AssistantTask;
  reworkNote?: string;
  summary?: string;
  locale?: Locale;
}): string {
  const locale = input.locale ?? getCurrentLocale();
  const cleanSummary = sanitizeHumanSummary(input.summary);
  if (input.state === 'dispatching') {
    return bi(`正在向 ${input.targetName} 同步任务上下文与验收要求…`, `Syncing brief and criteria to ${input.targetName}…`, locale);
  }
  if (input.state === 'waiting') {
    return bi(`计划便签已就绪，等你确认后交给 ${input.targetName} 开工`, `Plan ready — awaiting approval before ${input.targetName} starts`, locale);
  }
  if (input.state === 'rework') {
    const note = sanitizeHumanSummary(input.reworkNote);
    if (note) {
      return bi(`按返工要点继续推进：${note}`, `Reworking per feedback: ${note}`, locale);
    }
    const round = Math.max(2, (input.task?.round ?? 1) + 1);
    return bi(`${input.targetName} 正在执行第 ${round} 轮返工…`, `${input.targetName} is running round ${round} rework…`, locale);
  }
  if (input.state === 'running') {
    if (input.targetSessionState === 'running_tool') {
      return bi(`${input.targetName} 正在调用工具推进任务…`, `${input.targetName} is running tools on this task…`, locale);
    }
    if (input.targetSessionState === 'thinking') {
      return bi(`${input.targetName} 正在分析上下文与方案…`, `${input.targetName} is reasoning through the task…`, locale);
    }
    if (input.targetSessionState === 'starting') {
      return bi(`正在唤醒 ${input.targetName} 侧边会话…`, `Starting ${input.targetName} side session…`, locale);
    }
    return cleanSummary || bi(`${input.targetName} 正在侧边会话执行中…`, `${input.targetName} is working in a side session…`, locale);
  }
  if (input.state === 'needs') {
    return cleanSummary || bi(`${input.targetName} 需要你拍板或补充方向后继续`, `${input.targetName} needs your input to proceed`, locale);
  }
  if (input.state === 'review') {
    return cleanSummary || bi(`${input.targetName} 已提交结果，等待验收`, `${input.targetName} submitted results for review`, locale);
  }
  if (input.state === 'succeeded') {
    return cleanSummary || bi('已验收通过并闭环归档', 'Accepted and completed', locale);
  }
  if (input.state === 'failed') {
    return cleanSummary || bi(`${input.targetName} 执行受阻或中断，可展开查看详情`, `${input.targetName} encountered an issue — expand for details`, locale);
  }
  return cleanSummary || bi('该事项已取消停止', 'This task was cancelled', locale);
}

/** 匹配 dispatch 事件对应的真实任务（优先 taskId，其次同调度会话下标题最贴近的事项）。 */
export function matchDispatchTask(
  dispatch: ParsedDispatchCall,
  tasks: readonly AssistantTask[],
  ownerSessionId?: string
): AssistantTask | undefined {
  if (dispatch.taskId) {
    const byId = tasks.find(task => task.id === dispatch.taskId);
    if (byId) return byId;
  }
  if (dispatch.targetSessionId) {
    const bySession = tasks.find(task => task.sessionId === dispatch.targetSessionId);
    if (bySession) return bySession;
  }
  if (!dispatch.title) return undefined;
  const normalizedTitle = dispatch.title.trim();
  const eventMs = Date.parse(dispatch.timestamp);
  let best: AssistantTask | undefined;
  let bestDiff = Number.POSITIVE_INFINITY;
  for (const task of tasks) {
    if (ownerSessionId && task.ownerSessionId && task.ownerSessionId !== ownerSessionId) continue;
    const titleMatches = task.title.trim() === normalizedTitle || taskDisplayTitle(task).trim() === normalizedTitle;
    if (!titleMatches) continue;
    const createdMs = Date.parse(task.createdAt);
    const diff = Number.isFinite(eventMs) && Number.isFinite(createdMs) ? Math.abs(createdMs - eventMs) : 0;
    if (diff < bestDiff) {
      bestDiff = diff;
      best = task;
    }
  }
  return best;
}
