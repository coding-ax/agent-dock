import { stripLegacyUnmanagedBackgroundNotice, type TaskRecord } from '@agent-dock/agent-dock-shared';

export interface ContextBridgeOptions {
  /** 正在重试/发起的当前任务 ID，不能把自己写进历史摘要。 */
  excludeTaskId?: string;
  /** 最多纳入多少轮历史对话（取最近 N 轮）。 */
  maxTurns?: number;
  /** 单条用户消息上限字符数。 */
  maxUserChars?: number;
  /** 单条助手回复上限字符数。 */
  maxAssistantChars?: number;
  /** 整个衔接块的总字符预算，确保不会撑爆任意备用模型上下文窗口。 */
  maxTotalChars?: number;
}

const DEFAULT_MAX_TURNS = 8;
const DEFAULT_MAX_USER_CHARS = 1_200;
const DEFAULT_MAX_ASSISTANT_CHARS = 1_800;
const DEFAULT_MAX_TOTAL_CHARS = 12_000;

function truncateMiddleOrTail(text: string, limit: number): string {
  const normalized = text.trim();
  if (normalized.length <= limit) return normalized;
  return `${normalized.slice(0, Math.max(1, limit - 1)).trimEnd()}…`;
}

/**
 * 基于 AgentDock SQLite 里已保留的历史轮次构建紧凑的上下文衔接块。
 * 仅在底层 provider session 因跨网关/跨模型不兼容而重建后，于下一轮透明注入一次，
 * 不改变时间线中展示的原始用户消息。
 */
export function buildSessionContextBridge(
  tasks: readonly TaskRecord[],
  options: ContextBridgeOptions = {}
): string | undefined {
  const maxTurns = Math.max(1, options.maxTurns ?? DEFAULT_MAX_TURNS);
  const maxUserChars = Math.max(120, options.maxUserChars ?? DEFAULT_MAX_USER_CHARS);
  const maxAssistantChars = Math.max(120, options.maxAssistantChars ?? DEFAULT_MAX_ASSISTANT_CHARS);
  const maxTotalChars = Math.max(800, options.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS);

  const eligible = [...tasks]
    .filter(task => task.id !== options.excludeTaskId)
    .filter(task => task.status === 'completed' || (task.status === 'interrupted' && Boolean(stripLegacyUnmanagedBackgroundNotice(task.finalText ?? '').trim())))
    .filter(task => Boolean(task.prompt?.trim()))
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt));

  if (!eligible.length) return undefined;

  const recent = eligible.slice(-maxTurns);
  const blocks: string[] = [];
  let remainingBudget = maxTotalChars;

  // 从最近一轮倒序纳入，确保在字符预算受限时优先保留最新上下文。
  for (let i = recent.length - 1; i >= 0; i--) {
    const task = recent[i]!;
    const turnNumber = eligible.length - recent.length + i + 1;
    const userText = truncateMiddleOrTail(task.prompt, maxUserChars);
    const sanitizedFinalText = task.finalText ? stripLegacyUnmanagedBackgroundNotice(task.finalText).trim() : '';
    const assistantText = sanitizedFinalText
      ? truncateMiddleOrTail(sanitizedFinalText, maxAssistantChars)
      : undefined;
    const block = assistantText
      ? `[第 ${turnNumber} 轮 · 用户]\n${userText}\n[第 ${turnNumber} 轮 · 助手]\n${assistantText}`
      : `[第 ${turnNumber} 轮 · 用户]\n${userText}`;
    if (block.length > remainingBudget && blocks.length > 0) break;
    const fitted = block.length > remainingBudget ? truncateMiddleOrTail(block, remainingBudget) : block;
    blocks.unshift(fitted);
    remainingBudget -= fitted.length + 2;
    if (remainingBudget <= 200) break;
  }

  if (!blocks.length) return undefined;

  return [
    '[AgentDock 会话上下文衔接]',
    '由于切换模型或网关，底层会话已自动重建（AgentDock 会话与历史记录保持不变）。以下是此前最近的对话摘要，请直接衔接上下文回应用户的最新消息，无需复述本说明：',
    `<previous-conversation-summary turns="${blocks.length}">`,
    blocks.join('\n\n'),
    '</previous-conversation-summary>'
  ].join('\n');
}

export function prependContextBridge(prompt: string, bridge: string | undefined): string {
  if (!bridge?.trim()) return prompt;
  return `${bridge}\n\n[当前用户消息]\n${prompt}`;
}

/** 明确不能靠重建底层会话解决的错误（额度耗尽、限流、认证失效、网络故障、超时、主动取消）。 */
const NON_RECOVERABLE_SESSION_ERROR_RE = new RegExp([
  '\\b429\\b',
  'rate[\\s_-]?limit',
  'too many requests',
  'insufficient[\\s_-]?quota',
  'quota\\s*(?:exceeded|exhausted|limit|reached)',
  'credit\\s+balance\\s+is\\s+too\\s+low',
  'billing',
  '额度',
  '\\b401\\b',
  '\\b403\\b',
  'unauthenticated',
  'unauthorized',
  'invalid[\\s_-]?api[\\s_-]?key',
  'authentication\\s+failed',
  'econnrefused',
  'enotfound',
  'etimedout',
  'econnreset',
  'fetch failed',
  'network\\s+error',
  '连续\\s*\\d+\\s*秒无任何活动',
  'timed\\s+out',
  'cancelled|canceled|interrupted'
].join('|'), 'i');

/** 无论是否刚切换模型/网关，均明确指向底层会话历史或状态损坏/跨供应商不兼容的错误特征。 */
const UNCONDITIONAL_SESSION_INCOMPATIBLE_RE = new RegExp([
  'invalid\\s+signature\\s+in\\s+thinking\\s+block',
  'thinking\\.?signature',
  'signature[^\\n]*thinking',
  'thinking\\s+or\\s+redacted_thinking\\s+blocks[^\\n]*cannot\\s+be\\s+modified',
  'expected[^\\n]*(?:thinking|redacted_thinking)',
  'unexpected\\s+tool_use_id',
  'tool_use[^\\n]*without[^\\n]*tool_result',
  'encrypted_content',
  'encrypted\\s+reasoning',
  'previous_response_id',
  'model_provider[^\\n]*mismatch',
  'provider[^\\n]*mismatch',
  'different\\s+provider',
  'could\\s+not\\s+be\\s+resumed',
  'resource\\s+not\\s+found',
  '(?:thread|session)[^\\n]*not\\s+found',
  'no\\s+rollout\\s+found',
  'session\\s+has\\s+ended',
  'query\\s+closed',
  'query\\s+stream[^\\n]*ended',
  'cannot\\s+replay\\s+saved\\s+model',
  'cannot\\s+apply\\s+--model',
  'did\\s+not\\s+advertise\\s+(?:that\\s+model|model\\s+support)'
].join('|'), 'i');

/** 刚切换过模型或网关后，首次发起轮次立即失败（且未产生任何工具调用）时可视为底层会话不兼容的错误特征。 */
const POST_SWITCH_SESSION_INCOMPATIBLE_RE = new RegExp([
  'invalid_request_error',
  'invalid\\s+params',
  'invalid\\s+value\\s+for\\s+config\\s+option',
  'bad\\s+request',
  '\\b400\\b',
  'unsupported\\s+model',
  'model[^\\n]*(?:not\\s+supported|not\\s+found|unavailable)',
  'does\\s+not\\s+support\\s+(?:thinking|reasoning|tools|images)',
  'incompatible',
  'agent\\s+exited\\s+with\\s+code',
  '无法将\\s*Codex\\s*权限模式设为'
].join('|'), 'i');

/**
 * 判断本轮发前/首次请求失败是否源于底层 provider session 与新网关/新模型不兼容，
 * 可以安全地通过「丢弃旧底层 session + 注入 SQLite 历史摘要 + 重试一次」自愈。
 */
export function isRecoverableTurnSessionError(
  message: string | undefined,
  options: { recentlySwitched: boolean }
): boolean {
  const text = (message ?? '').trim();
  if (!text) return false;
  if (NON_RECOVERABLE_SESSION_ERROR_RE.test(text)) return false;
  if (UNCONDITIONAL_SESSION_INCOMPATIBLE_RE.test(text)) return true;
  if (options.recentlySwitched && POST_SWITCH_SESSION_INCOMPATIBLE_RE.test(text)) return true;
  return false;
}
