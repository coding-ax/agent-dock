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
  profile?: string;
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
const NON_ZERO_EXIT_CODE_RE = /^(?:Command exited with code|Exited with (?:status|code)|Process exited with code)\s+(-?[1-9]\d*)(?:\s|\.|,|:|$)/i;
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
  let compact = modelLabel.trim();
  if (!compact) return undefined;
  // 去掉网关提供商前缀（如 workbuddy/deepseek-v4.1-flash → deepseek-v4.1-flash；完整模型 ID 保留在 title 提示里）
  if (compact.includes('/')) {
    const tail = compact.split('/').pop()?.trim();
    if (tail) compact = tail;
  }
  const lowerActor = actorName.toLowerCase();
  if (lowerActor.includes('claude') && /^claude-/i.test(compact)) {
    return compact.replace(/^claude-/i, '');
  }
  if (lowerActor.includes('gemini') && /^gemini-/i.test(compact)) {
    return compact.replace(/^gemini-/i, '');
  }
  if (lowerActor.includes('codex') && /-codex$/i.test(compact)) {
    return compact.replace(/-codex$/i, '');
  }
  return compact;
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

/** 过滤纯 shell 变量占位符（如 `$NOTES` / `${MSG}`），避免把未展开的变量名直接展示给用户。 */
function cleanLiteralFlagValue(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  if (/^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/.test(trimmed)) return undefined;
  return trimmed;
}

/** 提取命令行标志值：兼容 `--flag "a b"`、`--flag 'a b'`、`--flag=val` 与转义引号。 */
function extractFlagValue(command: string, flagName: string): string | undefined {
  const re = new RegExp(`(?:^|\\s)--${flagName}(?:=|\\s+)(?:"((?:[^"\\\\]|\\\\.)*)"|'([^']*)'|([^\\s"']+))`);
  const match = command.match(re);
  const raw = match?.[1] ?? match?.[2] ?? match?.[3];
  return cleanLiteralFlagValue(raw?.replace(/\\(["\\])/g, '$1'));
}

/** 提取可重复标志的全部值（例如多条 `--done-when "..."`）。 */
function extractAllFlagValues(command: string, flagName: string): string[] {
  const re = new RegExp(`(?:^|\\s)--${flagName}(?:=|\\s+)(?:"((?:[^"\\\\]|\\\\.)*)"|'([^']*)'|([^\\s"']+))`, 'g');
  const results: string[] = [];
  for (const match of command.matchAll(re)) {
    const raw = match[1] ?? match[2] ?? match[3];
    const clean = cleanLiteralFlagValue(raw?.replace(/\\(["\\])/g, '$1'));
    if (clean) results.push(clean);
  }
  return results;
}

/** 读取未压扁换行符的原始命令文本（用于准确剥离 heredoc 与多行续行）。 */
function rawToolCommand(input: unknown): string | undefined {
  if (typeof input === 'string') return input.trim() || undefined;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const record = input as Record<string, unknown>;
  for (const key of ['command', 'cmd', 'CommandLine']) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value;
    if (Array.isArray(value) && value.every(part => ['string', 'number', 'boolean'].includes(typeof part))) {
      const joined = value.map(String).join(' ').trim();
      if (joined) return joined;
    }
  }
  return undefined;
}

/** 剥离 shell heredoc 正文（如 `NOTES=$(cat <<'EOF' ... EOF)`），防止任务说明里的文字干扰命令解析与 `--help` 过滤。 */
function stripShellHeredocs(raw: string): string {
  const lines = raw.split(/\r?\n/);
  const kept: string[] = [];
  let activeDelimiter: string | null = null;
  let stripTabs = false;

  for (const line of lines) {
    if (activeDelimiter !== null) {
      const candidate = stripTabs ? line.replace(/^\t+/, '') : line;
      if (candidate.trim() === activeDelimiter) {
        activeDelimiter = null;
        stripTabs = false;
      }
      continue;
    }
    kept.push(line);
    const heredocMatch = line.match(/<<(-?)\s*(?:\\?['"]?)([A-Za-z_][A-Za-z0-9_]*)(?:['"]?)(?:\s|$|\)|;)/);
    if (heredocMatch) {
      stripTabs = heredocMatch[1] === '-';
      activeDelimiter = heredocMatch[2]!;
    }
  }
  return kept.join('\n');
}

/** 移除双引号/单引号内的字面内容，仅保留命令骨架用于 `--help` / `-h` 识别。 */
function stripQuotedStrings(segment: string): string {
  return segment
    .replace(/"(?:[^"\\]|\\.)*"/g, '""')
    .replace(/'[^']*'/g, "''");
}

const IGNORED_COMMAND_HEAD_RE = /^\s*(?:rg|grep|egrep|fgrep|git|echo|printf|cat|sed|awk|python3?|perl|ruby|sqlite3)\b/i;
const DIRECT_CLI_TASK_RE = /(?:^|[\s;&|(])(?:agent-dock|agentdock)\s+task\s+(start|plan|review|append)\b/;
const NODE_CLI_TASK_RE = /(?:^|[\s;&|(])(?:['"]?[^\s'"|&;]*node(?:\.exe)?['"]?\s+['"]?[^\s'"|&;]*(?:@agent-dock[\\/]cli|agent-dock)[\\/\w.-]*cli\.(?:m?js|cjs)['"]?|npx\s+(?:-y\s+)?@agent-dock\/cli)\s+task\s+(start|plan|review|append)\b/;
const VAR_CLI_TASK_RE = /(?:^|[\s;&|(])(?:["']?\$\{?[A-Za-z_][A-Za-z0-9_]*\}?["']?\s+){1,2}task\s+(start|plan|review|append)\b/;
const SCRIPT_BINDS_AGENTDOCK_CLI_RE = /(?:@agent-dock[\\/]cli[\\/\w.-]*cli\.(?:m?js|cjs)|apps[\\/]server[\\/]dist[\\/]cli\.js|(?:^|[\s;'"])agent-dock(?:['"\s]|$))/;

function findDispatchInvocation(rawCommand: string, outputText: string | undefined): {
  sub: 'start' | 'plan' | 'review' | 'append';
  tail: string;
  matchedLine: string;
} | null {
  const withoutHeredocs = stripShellHeredocs(rawCommand);
  // 合并反斜杠多行续行，保留独立命令换行边界
  const normalized = withoutHeredocs.replace(/\\\r?\n\s*/g, ' ');
  const hasCliBinding = SCRIPT_BINDS_AGENTDOCK_CLI_RE.test(normalized)
    || Boolean(outputText && /\batask_[a-zA-Z0-9_-]+\b/.test(outputText) && /(?:状态：|会话：|"id"\s*:\s*"atask_)/.test(outputText));

  const lines = normalized.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (IGNORED_COMMAND_HEAD_RE.test(line)) continue;
    // 跳过 `node -e '...'` 之类的行内脚本
    if (/^\s*['"]?[^\s'"]*node(?:\.exe)?['"]?\s+(?:-e|--eval)\b/.test(line)) continue;

    // 按顶层命令分隔符（; / && / ||）拆分，避免同屏里前一条命令干扰
    const segments = splitShellStatements(line);
    for (const seg of segments) {
      const trimmedSeg = seg.trim();
      if (!trimmedSeg || IGNORED_COMMAND_HEAD_RE.test(trimmedSeg)) continue;
      if (/^\s*['"]?[^\s'"]*node(?:\.exe)?['"]?\s+(?:-e|--eval)\b/.test(trimmedSeg)) continue;

      const match = trimmedSeg.match(DIRECT_CLI_TASK_RE)
        ?? trimmedSeg.match(NODE_CLI_TASK_RE)
        ?? (hasCliBinding ? trimmedSeg.match(VAR_CLI_TASK_RE) : null);
      if (!match) continue;

      const sub = match[1] as 'start' | 'plan' | 'review' | 'append';
      const tail = trimmedSeg.slice((match.index ?? 0) + match[0].length);
      return { sub, tail, matchedLine: trimmedSeg };
    }
  }
  return null;
}

/** 在不拆破引号的前提下按 `;` / `&&` / `||` 拆分单行 shell 语句。 */
function splitShellStatements(line: string): string[] {
  const parts: string[] = [];
  let buf = '';
  let quote: '"' | "'" | null = null;
  let escape = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (escape) {
      buf += ch;
      escape = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      buf += ch;
      escape = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      buf += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
      continue;
    }
    if (ch === ';') {
      parts.push(buf);
      buf = '';
      continue;
    }
    if ((ch === '&' && line[i + 1] === '&') || (ch === '|' && line[i + 1] === '|')) {
      parts.push(buf);
      buf = '';
      i++;
      continue;
    }
    buf += ch;
  }
  if (buf) parts.push(buf);
  return parts;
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

function hasNonZeroExitCode(data: Record<string, unknown>, outputText: string | undefined): boolean {
  const inspectRecord = (rec: Record<string, unknown>): boolean => {
    const rawCode = rec.exitCode ?? rec.exit_code;
    if (typeof rawCode === 'number' && Number.isFinite(rawCode) && rawCode !== 0) return true;
    if (rec.isError === true || rec.is_error === true) return true;
    return false;
  };
  if (inspectRecord(data)) return true;
  if (data.output && typeof data.output === 'object' && inspectRecord(data.output as Record<string, unknown>)) {
    return true;
  }
  if (!outputText) return false;
  return NON_ZERO_EXIT_CODE_RE.test(outputText.trimStart());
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
    const titleLine = trimmed.split(/\r?\n/).find(line => line.includes(taskIdMatch[1]!));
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
 * 兼容直接调用 `agent-dock`、直接 `node .../cli.js`、`npx @agent-dock/cli` 以及
 * Antigravity 等宿主使用的多行 shell 变量脚本（`NODE='...'` / `CLI='...'` / `"$NODE" "$CLI" task start \`）。
 * 返回 null 表示普通工具调用，继续沿用常规 ToolsStep/ToolCard 呈现。
 */
export function parseDispatchToolEvent(event: TimelineEvent): ParsedDispatchCall | null {
  if (event.type !== 'tool_call' && event.type !== 'tool_result') return null;
  const rawCommand = rawToolCommand(event.data.input)
    ?? toolCommand(event.data.input);
  if (!rawCommand) return null;

  const outputText = extractToolOutputText(event.data.output);
  const invocation = findDispatchInvocation(rawCommand, outputText);
  if (!invocation) return null;

  const { sub, tail, matchedLine } = invocation;
  // 仅当 task 子命令自身携带裸 `--help` / `-h` 参数（排除引号内正文）时视为帮助查询
  const unquotedTail = stripQuotedStrings(tail);
  if (/(?:^|\s)(?:--help|-h)(?:\s|$)/.test(unquotedTail)) return null;

  let action: DispatchToolAction | null = null;
  if (sub === 'start') action = 'start';
  else if (sub === 'plan') action = 'plan';
  else if (sub === 'append') action = 'append';
  else if (sub === 'review') {
    const verdict = extractFlagValue(tail, 'verdict');
    if (verdict === 'rework') action = 'rework';
    else return null;
  }
  if (!action) return null;

  const positionalMatch = tail.match(/^\s+(?:"([^"]+)"|'([^']+)'|([^\s-][^\s]*))/);
  const positional = positionalMatch?.[1] ?? positionalMatch?.[2] ?? positionalMatch?.[3];
  const positionalTaskId = positional && positional.startsWith('atask_') ? positional : undefined;

  const fromOutput = parseTaskFromOutput(outputText);

  const title = extractFlagValue(tail, 'title') ?? extractFlagValue(tail, 'stage') ?? fromOutput.title;
  const targetAgentId = extractFlagValue(tail, 'agent') ?? fromOutput.agentId;
  const targetModel = extractFlagValue(tail, 'model') ?? fromOutput.model;
  const profile = extractFlagValue(tail, 'profile');
  const doneWhen = extractAllFlagValues(tail, 'done-when');
  const notes = extractFlagValue(tail, 'notes');
  const reworkNote = action === 'rework'
    ? extractFlagValue(tail, 'note')
    : action === 'append'
      ? extractFlagValue(tail, 'text')
      : undefined;

  const statusRaw = typeof event.data.status === 'string' ? event.data.status.trim().toLowerCase() : '';
  const terminal = isTerminalToolStatus(event.data.status) || event.type === 'tool_result';
  const failed = FAILED_TOOL_STATUSES.has(statusRaw) || hasNonZeroExitCode(event.data as Record<string, unknown>, outputText);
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
    profile,
    doneWhen,
    notes,
    reworkNote,
    timestamp: event.timestamp,
    startedAt: typeof event.data.startedAt === 'string' ? event.data.startedAt : event.timestamp,
    completedAt: typeof event.data.completedAt === 'string' ? event.data.completedAt : undefined,
    terminal,
    failed,
    command: matchedLine,
    outputText
  };
}

/** 从一组事件中提取去重后的派活/交接事件列表（供进行中与收口态共用）。 */
export function extractDispatchCallsFromEvents(events: readonly TimelineEvent[]): ParsedDispatchCall[] {
  const calls: ParsedDispatchCall[] = [];
  const indexByKey = new Map<string, number>();

  const registerKeys = (call: ParsedDispatchCall, idx: number) => {
    if (call.toolCallId) indexByKey.set(`call:${call.toolCallId}`, idx);
    if (call.taskId) indexByKey.set(`task:${call.action}:${call.taskId}`, idx);
    indexByKey.set(`cmd:${call.action}:${call.command.trim()}`, idx);
    indexByKey.set(`ev:${call.eventId}`, idx);
  };

  for (const event of events) {
    const parsed = parseDispatchToolEvent(event);
    if (!parsed) continue;
    const canMatchByCommand = (candidate: ParsedDispatchCall): boolean => {
      if (parsed.toolCallId && candidate.toolCallId && parsed.toolCallId !== candidate.toolCallId) return false;
      if (parsed.taskId && candidate.taskId && parsed.taskId !== candidate.taskId) return false;
      if (parsed.failed !== candidate.failed && (parsed.terminal && candidate.terminal)) return false;
      return true;
    };

    const candidateKeys = [
      parsed.toolCallId ? `call:${parsed.toolCallId}` : null,
      parsed.taskId ? `task:${parsed.action}:${parsed.taskId}` : null,
      `cmd:${parsed.action}:${parsed.command.trim()}`,
      `ev:${parsed.eventId}`
    ].filter((key): key is string => Boolean(key));

    let existingIdx: number | undefined;
    for (const key of candidateKeys) {
      const found = indexByKey.get(key);
      if (found === undefined) continue;
      if (key.startsWith('cmd:') && !canMatchByCommand(calls[found]!)) continue;
      existingIdx = found;
      break;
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
        profile: parsed.profile ?? prev.profile,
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
  return calls;
}

/** 从一轮活动分组中提取去重后的派活/交接事件列表（供收口态长期留存与进行中实时渲染）。 */
export function extractDispatchCallsFromGroups(groups: readonly TimelineActivityGroup[]): ParsedDispatchCall[] {
  const flat: TimelineEvent[] = [];
  for (const group of groups) {
    for (const event of group.events) flat.push(event);
  }
  return extractDispatchCallsFromEvents(flat);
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

/**
 * 提炼主卡片表面专用的一句话精简结论：
 * - 剔除长证据括注（`（证据：…）` / `(evidence: …)`）与 Markdown 装饰符；
 * - 仅截取首句/首行并严格收敛长度，避免主时间线里出现刷屏长段文字；完整内容留在按需展开的详情抽屉中。
 */
export function compactOneLineSummary(raw: string | undefined, maxChars = 76): string {
  const cleaned = sanitizeHumanSummary(raw)
    .replace(/（\s*证据\s*[：:][\s\S]*?）/g, '')
    .replace(/\(\s*evidence\s*[:：][\s\S]*?\)/gi, '')
    .replace(/^#+\s*/gm, '')
    .replace(/[*`>]+/g, '')
    .replace(/\s*\r?\n+\s*/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!cleaned) return '';
  const sentenceBreak = cleaned.search(/[。！？!?](?:\s|$)|(?:\.\s)/);
  const firstClause = sentenceBreak > 0 && sentenceBreak <= maxChars
    ? cleaned.slice(0, sentenceBreak + 1).trim()
    : cleaned;
  if (firstClause.length <= maxChars) return firstClause;
  return `${firstClause.slice(0, Math.max(12, maxChars - 1)).replace(/[，,；;：:、\s]+$/, '')}…`;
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
  sourceName?: string;
  targetSessionState?: string;
  task?: AssistantTask;
  reworkNote?: string;
  summary?: string;
  locale?: Locale;
}): string {
  const locale = input.locale ?? getCurrentLocale();
  const briefSummary = compactOneLineSummary(input.summary);
  if (input.state === 'dispatching') {
    return bi(`正在交接给 ${input.targetName}…`, `Handing off to ${input.targetName}…`, locale);
  }
  if (input.state === 'waiting') {
    return bi(`待你确认后交给 ${input.targetName} 开工`, `Waiting to start with ${input.targetName}`, locale);
  }
  if (input.state === 'rework') {
    const note = compactOneLineSummary(input.reworkNote, 56);
    if (note) {
      return bi(`返工：${note}`, `Rework: ${note}`, locale);
    }
    const round = Math.max(2, (input.task?.round ?? 1) + 1);
    return bi(`${input.targetName} 第 ${round} 轮返工中…`, `${input.targetName} running round ${round}…`, locale);
  }
  if (input.state === 'running') {
    if (input.targetSessionState === 'running_tool') {
      return bi(`${input.targetName} 正在调用工具…`, `${input.targetName} is running tools…`, locale);
    }
    if (input.targetSessionState === 'thinking') {
      return bi(`${input.targetName} 正在分析方案…`, `${input.targetName} is thinking…`, locale);
    }
    if (input.targetSessionState === 'starting') {
      return bi(`正在唤醒 ${input.targetName}…`, `Starting ${input.targetName}…`, locale);
    }
    return bi(`${input.targetName} 正在执行…`, `${input.targetName} is working…`, locale);
  }
  if (input.state === 'needs') {
    return briefSummary || bi(`需要你拍板后继续`, `Needs your input to continue`, locale);
  }
  if (input.state === 'review') {
    const reviewer = input.sourceName?.trim();
    return briefSummary || (reviewer
      ? bi(`已提交结果，${reviewer} 正在核对验收…`, `Result submitted — ${reviewer} reviewing…`, locale)
      : bi(`已提交结果，正在核对验收…`, `Result submitted — reviewing…`, locale));
  }
  if (input.state === 'succeeded') {
    return briefSummary || bi('已验收归档', 'Accepted', locale);
  }
  if (input.state === 'failed') {
    return briefSummary || bi(`${input.targetName} 执行异常，点详情查看`, `${input.targetName} hit an error`, locale);
  }
  return briefSummary || bi('已取消', 'Cancelled', locale);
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
  if (dispatch.failed) return undefined;
  if ((dispatch.action === 'start' || dispatch.action === 'plan') && dispatch.terminal && dispatch.outputText) {
    return undefined;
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

/**
 * 对同一批派发记录按最终解析出的真实任务 ID 做二次去重：
 * - 两条同动作记录指向同一个 `task.id` 时，仅保留有效（非失败）、携带显式 ID 且更新的一条；
 * - 未解析到 `task.id` 的记录（例如独立的失败调用或尚未落库的派发）保持原样，不互相误合并。
 */
export function dedupeDispatchCallsByTask(
  calls: readonly ParsedDispatchCall[],
  tasks: readonly AssistantTask[],
  ownerSessionId?: string
): ParsedDispatchCall[] {
  if (calls.length <= 1) return [...calls];

  const resolvedTaskIds = calls.map(call => matchDispatchTask(call, tasks, ownerSessionId)?.id ?? call.taskId);
  const winnerIndexByKey = new Map<string, number>();

  const score = (call: ParsedDispatchCall): number => {
    let value = 0;
    if (!call.failed) value += 100;
    if (call.taskId) value += 20;
    if (call.targetSessionId) value += 10;
    if (call.terminal) value += 5;
    return value;
  };

  for (let i = 0; i < calls.length; i++) {
    const taskId = resolvedTaskIds[i];
    if (!taskId) continue;
    const call = calls[i]!;
    const key = `${call.action}:${taskId}`;
    const prevIdx = winnerIndexByKey.get(key);
    if (prevIdx === undefined) {
      winnerIndexByKey.set(key, i);
      continue;
    }
    const prevCall = calls[prevIdx]!;
    const prevScore = score(prevCall);
    const currScore = score(call);
    if (currScore > prevScore) {
      winnerIndexByKey.set(key, i);
      continue;
    }
    if (currScore === prevScore) {
      const prevTs = Date.parse(prevCall.startedAt ?? prevCall.timestamp);
      const currTs = Date.parse(call.startedAt ?? call.timestamp);
      if (Number.isFinite(currTs) && (!Number.isFinite(prevTs) || currTs >= prevTs)) {
        winnerIndexByKey.set(key, i);
      }
    }
  }

  return calls.filter((_, idx) => {
    const taskId = resolvedTaskIds[idx];
    if (!taskId) return true;
    const key = `${calls[idx]!.action}:${taskId}`;
    return winnerIndexByKey.get(key) === idx;
  });
}
