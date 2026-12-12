import { createHash } from 'node:crypto';
import {
  normalizeLarkReactionEmoji,
  tShared,
  type AskUserQuestionAnswerItem,
  type AskUserQuestionSpec,
  type Locale
} from '@agent-dock/agent-dock-shared';
import { getActiveServerLocale } from '../locale-service.js';
import type { LarkAllowedUser } from './config.js';
import { LarkServiceError, type LarkCardService } from './service.js';
import type { LarkTurnTracker } from './turn-tracker.js';

/**
 * 飞书消息表情回应触发交互确认（Issue #76）：
 * - 监听 `im.message.reaction.created_v1`，将机器人待确认消息上的正向/负向表情映射为确认或拒绝信号；
 * - 严格排除机器人/应用自身表情、非目标消息、未授权操作者与重复表情事件；
 * - 确认/拒绝生效后可选在原消息下发送轻量线程/引用回执，便于群内成员看清状态。
 */

export type LarkReactionConfirmIntent = 'confirm' | 'reject';
export type LarkReactionConfirmationTargetScope = 'pending_only' | 'bot_messages';

export type LarkReactionConfirmationTargetKind =
  | 'confirm_action_card'
  | 'ask_user_question_card'
  | 'task_recovery_card'
  | 'herder_permission'
  | 'bot_reply_message'
  | 'avatar_reply_message';

export type LarkReactionConfirmationIgnoreReason =
  | 'disabled'
  | 'bot_reaction'
  | 'self_bot_reaction'
  | 'emoji_not_mapped'
  | 'not_target_message'
  | 'message_not_awaiting_confirmation'
  | 'ambiguous_question_card'
  | 'operator_not_allowed'
  | 'duplicate'
  | 'already_resolved'
  | 'session_unavailable'
  | 'unsupported'
  | 'dispatch_failed';

export interface LarkReactionConfirmationConfig {
  /** 总开关：是否启用通过表情回应触发交互确认（默认开启）。 */
  enabled: boolean;
  /**
   * 生效目标范围：
   * - `bot_messages`（默认）：同时覆盖待确认交互卡（操作确认卡 / 断点恢复卡 / 终端语义权限确认 / 含单一推荐项的询问卡）
   *   与已追踪的机器人会话回复消息；
   * - `pending_only`：仅对显式待确认交互卡/权限确认生效。
   */
  targetScope: LarkReactionConfirmationTargetScope;
  /** 正向确认/同意表情列表（规范化飞书 emoji_type）。 */
  confirmEmojis: string[];
  /** 负向拒绝/取消表情列表（规范化飞书 emoji_type；空数组表示仅启用正向确认）。 */
  rejectEmojis: string[];
  /** 是否在确认/拒绝成功后向原消息发送轻量线程/引用回执，默认 true。 */
  ackReply: boolean;
}

export interface LarkReactionConfirmationConfigInput {
  enabled?: boolean;
  targetScope?: LarkReactionConfirmationTargetScope;
  confirmEmojis?: string[];
  rejectEmojis?: string[];
  ackReply?: boolean;
}

export const DEFAULT_REACTION_CONFIRM_EMOJIS = ['DONE', 'THUMBSUP', 'OK', 'CheckMark'] as const;
export const DEFAULT_REACTION_REJECT_EMOJIS = ['CrossMark', 'CROSS', 'NO', 'ThumbsDown'] as const;

export const defaultLarkReactionConfirmationConfig: LarkReactionConfirmationConfig = {
  enabled: true,
  targetScope: 'bot_messages',
  confirmEmojis: [...DEFAULT_REACTION_CONFIRM_EMOJIS],
  rejectEmojis: [...DEFAULT_REACTION_REJECT_EMOJIS],
  ackReply: true
};

/** 常见确认/拒绝表情的大小写回正表（补充 34 个精选表情之外的官方/常用编码）。 */
const extraCanonicalCodes = new Map<string, string>([
  ['cross', 'CROSS'],
  ['no', 'NO'],
  ['thumbsdown', 'ThumbsDown'],
  ['yes', 'YES'],
  ['ok', 'OK'],
  ['done', 'DONE'],
  ['thumbsup', 'THUMBSUP'],
  ['checkmark', 'CheckMark'],
  ['crossmark', 'CrossMark']
]);

/**
 * 规范化单个确认/拒绝表情代码：
 * - 支持飞书 emoji_type（含大小写与 `:DONE:` 包裹）与常见 Unicode（✅ / 👍 / 👌 / ✔️ / ❌ / 👎 / 🚫）；
 * - 空串返回 `''`，非法字符返回 `undefined`。
 */
export function normalizeConfirmationEmoji(input: unknown): string | undefined {
  const normalized = normalizeLarkReactionEmoji(input);
  if (normalized === undefined) return undefined;
  if (!normalized) return '';
  return extraCanonicalCodes.get(normalized.toLowerCase()) ?? normalized;
}

function normalizeEmojiList(values: unknown, fallback: readonly string[]): string[] {
  if (!Array.isArray(values)) return [...fallback];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of values) {
    const normalized = normalizeConfirmationEmoji(item);
    if (!normalized) continue;
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(normalized);
  }
  return result;
}

function validateEmojiListInput(values: unknown, fieldLabel: string): string[] {
  if (!Array.isArray(values)) {
    throw new LarkServiceError('INVALID_REACTION_CONFIRMATION_CONFIG', `${fieldLabel}必须是字符串数组`, 400);
  }
  if (values.length > 32) {
    throw new LarkServiceError('INVALID_REACTION_CONFIRMATION_CONFIG', `${fieldLabel}最多配置 32 个表情`, 400);
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of values) {
    if (typeof item !== 'string') {
      throw new LarkServiceError('INVALID_REACTION_CONFIRMATION_CONFIG', `${fieldLabel}中的每一项必须是字符串`, 400);
    }
    const normalized = normalizeConfirmationEmoji(item);
    if (!normalized) {
      throw new LarkServiceError(
        'INVALID_REACTION_CONFIRMATION_CONFIG',
        `${fieldLabel}包含无效表情代码：${item.trim() || '(空)'}`,
        400
      );
    }
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(normalized);
  }
  return result;
}

/** 校验保存请求中的 `reactionConfirmation` 输入；合法时返回合并后的最终配置，非法时抛出 400。 */
export function validateLarkReactionConfirmationConfigInput(
  input: LarkReactionConfirmationConfigInput | null | undefined,
  fallback: LarkReactionConfirmationConfig = defaultLarkReactionConfirmationConfig
): LarkReactionConfirmationConfig {
  const base = normalizeLarkReactionConfirmationConfig(fallback);
  if (input === undefined || input === null) return base;
  if (typeof input !== 'object') {
    throw new LarkServiceError('INVALID_REACTION_CONFIRMATION_CONFIG', 'reactionConfirmation 必须是对象', 400);
  }
  if (input.targetScope !== undefined && input.targetScope !== 'pending_only' && input.targetScope !== 'bot_messages') {
    throw new LarkServiceError(
      'INVALID_REACTION_CONFIRMATION_CONFIG',
      'reactionConfirmation.targetScope 只能是 pending_only 或 bot_messages',
      400
    );
  }
  const confirmEmojis = input.confirmEmojis !== undefined
    ? validateEmojiListInput(input.confirmEmojis, 'confirmEmojis')
    : [...base.confirmEmojis];
  const rejectEmojis = input.rejectEmojis !== undefined
    ? validateEmojiListInput(input.rejectEmojis, 'rejectEmojis')
    : [...base.rejectEmojis];
  const confirmKeys = new Set(confirmEmojis.map(code => code.toLowerCase()));
  const overlap = rejectEmojis.find(code => confirmKeys.has(code.toLowerCase()));
  if (overlap) {
    throw new LarkServiceError(
      'INVALID_REACTION_CONFIRMATION_CONFIG',
      `表情 ${overlap} 不能同时出现在确认与取消列表中`,
      400
    );
  }
  return {
    enabled: typeof input.enabled === 'boolean' ? input.enabled : base.enabled,
    targetScope: input.targetScope ?? base.targetScope,
    confirmEmojis,
    rejectEmojis,
    ackReply: typeof input.ackReply === 'boolean' ? input.ackReply : base.ackReply
  };
}

/** 从存储或可选输入安全还原 `LarkReactionConfirmationConfig`（容忍旧数据与缺失字段）。 */
export function normalizeLarkReactionConfirmationConfig(
  input?: LarkReactionConfirmationConfigInput | null,
  fallback: LarkReactionConfirmationConfig = defaultLarkReactionConfirmationConfig
): LarkReactionConfirmationConfig {
  const baseConfirm = normalizeEmojiList(fallback.confirmEmojis, DEFAULT_REACTION_CONFIRM_EMOJIS);
  const baseConfirmKeys = new Set(baseConfirm.map(code => code.toLowerCase()));
  const baseReject = normalizeEmojiList(fallback.rejectEmojis, DEFAULT_REACTION_REJECT_EMOJIS)
    .filter(code => !baseConfirmKeys.has(code.toLowerCase()));
  const base: LarkReactionConfirmationConfig = {
    enabled: typeof fallback.enabled === 'boolean' ? fallback.enabled : defaultLarkReactionConfirmationConfig.enabled,
    targetScope: fallback.targetScope === 'pending_only' ? 'pending_only' : 'bot_messages',
    confirmEmojis: baseConfirm,
    rejectEmojis: baseReject,
    ackReply: typeof fallback.ackReply === 'boolean' ? fallback.ackReply : defaultLarkReactionConfirmationConfig.ackReply
  };
  if (!input || typeof input !== 'object') return base;
  const confirmEmojis = input.confirmEmojis !== undefined
    ? normalizeEmojiList(input.confirmEmojis, base.confirmEmojis)
    : base.confirmEmojis;
  const confirmKeys = new Set(confirmEmojis.map(code => code.toLowerCase()));
  const rejectEmojis = (input.rejectEmojis !== undefined
    ? normalizeEmojiList(input.rejectEmojis, base.rejectEmojis)
    : base.rejectEmojis).filter(code => !confirmKeys.has(code.toLowerCase()));
  return {
    enabled: typeof input.enabled === 'boolean' ? input.enabled : base.enabled,
    targetScope: input.targetScope === 'pending_only' || input.targetScope === 'bot_messages'
      ? input.targetScope
      : base.targetScope,
    confirmEmojis,
    rejectEmojis,
    ackReply: typeof input.ackReply === 'boolean' ? input.ackReply : base.ackReply
  };
}

/** 将飞书 `emoji_type` 映射为确认（confirm）或拒绝/取消（reject）意图；未命中返回 `undefined`。 */
export function resolveReactionConfirmationIntent(
  emojiType: string,
  config: Pick<LarkReactionConfirmationConfig, 'confirmEmojis' | 'rejectEmojis'> = defaultLarkReactionConfirmationConfig
): { intent: LarkReactionConfirmIntent; emoji: string } | undefined {
  const normalized = normalizeConfirmationEmoji(emojiType);
  if (!normalized) return undefined;
  const target = normalized.toLowerCase();
  const matchedConfirm = config.confirmEmojis.find(code => code.toLowerCase() === target);
  if (matchedConfirm) return { intent: 'confirm', emoji: matchedConfirm };
  const matchedReject = config.rejectEmojis.find(code => code.toLowerCase() === target);
  if (matchedReject) return { intent: 'reject', emoji: matchedReject };
  return undefined;
}

export interface ReactionConfirmationPreflightEvent {
  messageId: string;
  emojiType: string;
  operatorType: 'user' | 'bot' | 'app' | 'unknown';
  operatorId?: string;
  operatorIdentity?: 'open_id' | 'user_id' | 'union_id' | 'app_id';
  appId?: string;
  actionTime?: string;
}

export type ReactionConfirmationPreflightResult =
  | { ok: true; intent: LarkReactionConfirmIntent; emoji: string; config: LarkReactionConfirmationConfig }
  | { ok: false; reason: 'disabled' | 'bot_reaction' | 'self_bot_reaction' | 'emoji_not_mapped' };

/**
 * 表情确认前置过滤：
 * 1. 关闭开关 → 跳过；
 * 2. 机器人/应用自身添加的表情 → 始终跳过，防止自激；
 * 3. 与机器人自身 open_id 相同的操作者 → 跳过；
 * 4. 不在确认/拒绝映射表内的普通表情 → 跳过。
 */
export function evaluateReactionConfirmationPreflight(input: {
  event: ReactionConfirmationPreflightEvent;
  config?: LarkReactionConfirmationConfigInput | null;
  botOpenId?: string;
}): ReactionConfirmationPreflightResult {
  const config = normalizeLarkReactionConfirmationConfig(input.config);
  if (!config.enabled) return { ok: false, reason: 'disabled' };
  const { event } = input;
  if (event.operatorType === 'bot' || event.operatorType === 'app') {
    return { ok: false, reason: 'bot_reaction' };
  }
  const botOpenId = input.botOpenId?.trim();
  if (botOpenId && event.operatorId?.trim() === botOpenId) {
    return { ok: false, reason: 'self_bot_reaction' };
  }
  const mapped = resolveReactionConfirmationIntent(event.emojiType, config);
  if (!mapped) return { ok: false, reason: 'emoji_not_mapped' };
  return { ok: true, intent: mapped.intent, emoji: mapped.emoji, config };
}

export type ResolvedAskQuestionReactionAction =
  | { ok: true; interaction: { skip?: boolean; answers?: AskUserQuestionAnswerItem[] } }
  | { ok: false; reason: 'ambiguous_question_card' };

/**
 * 将表情意图无歧义地映射到 AskUserQuestion 卡片交互：
 * - 负向表情（reject）：始终对应「跳过此询问卡片」（`skip: true`）；
 * - 正向表情（confirm）：仅在「单题、单选、且存在唯一推荐项（或唯一选项）」时自动选中该项，
 *   多题或无明确推荐项时拒绝猜测，返回 `ambiguous_question_card`。
 */
export function resolveAskUserQuestionReactionAction(
  spec: AskUserQuestionSpec,
  intent: LarkReactionConfirmIntent
): ResolvedAskQuestionReactionAction {
  if (intent === 'reject') {
    return { ok: true, interaction: { skip: true } };
  }
  if (!Array.isArray(spec.questions) || spec.questions.length !== 1) {
    return { ok: false, reason: 'ambiguous_question_card' };
  }
  const question = spec.questions[0]!;
  if (question.multi) {
    return { ok: false, reason: 'ambiguous_question_card' };
  }
  const recommended = question.options.filter(opt => opt.recommended === true);
  const chosen = recommended.length === 1
    ? recommended[0]
    : question.options.length === 1
      ? question.options[0]
      : undefined;
  if (!chosen) {
    return { ok: false, reason: 'ambiguous_question_card' };
  }
  return {
    ok: true,
    interaction: {
      answers: [{
        questionId: question.id,
        prompt: question.prompt,
        selectedValues: [chosen.value],
        selectedLabels: [chosen.label]
      }]
    }
  };
}

export type LarkReactionConfirmationResult =
  | {
      handled: true;
      outcome: 'confirmed' | 'rejected';
      targetKind: LarkReactionConfirmationTargetKind;
      intent: LarkReactionConfirmIntent;
      emoji: string;
      messageId: string;
      sessionId: string;
      taskId?: string;
      acked: boolean;
    }
  | {
      handled: boolean;
      outcome: 'ignored' | 'failed';
      reason: LarkReactionConfirmationIgnoreReason;
      targetKind?: LarkReactionConfirmationTargetKind;
      intent?: LarkReactionConfirmIntent;
      emoji?: string;
      messageId: string;
      detail?: string;
    };

/** 持久化表情确认幂等去重表 channel（按 appId 隔离，externalId 为目标 messageId）。 */
export const larkReactionConfirmChannel = (appId: string) => `lark-reaction-confirm:${appId}`;

/** 稳定的 runtime clientMessageId（短且无控制字符），防止重试/重投产生重复确认轮次。 */
export function larkReactionConfirmClientMessageId(appId: string, messageId: string): string {
  const digest = createHash('sha256').update(`${appId}\u0000${messageId}`, 'utf8').digest('hex').slice(0, 24);
  return `lrc:${digest}`;
}

/** 稳定的飞书回复回执幂等 uuid（<= 50 字符）。 */
export function larkReactionAckIdempotencyKey(
  appId: string,
  messageId: string,
  intent: LarkReactionConfirmIntent
): string {
  const digest = createHash('sha256').update(`${appId}\u0000${messageId}\u0000${intent}`, 'utf8').digest('hex').slice(0, 32);
  return `rcack-${digest}`;
}

export function formatReactionConfirmationAckText(input: {
  actorName?: string;
  intent: LarkReactionConfirmIntent;
  emoji: string;
  locale?: Locale;
}): string {
  const locale = input.locale ?? getActiveServerLocale();
  const actor = input.actorName?.trim() || tShared(locale, 'lark.reactionConfirm.defaultActor');
  return tShared(
    locale,
    input.intent === 'confirm' ? 'lark.reactionConfirm.ack.confirm' : 'lark.reactionConfirm.ack.reject',
    { actor, emoji: input.emoji }
  );
}

export function buildBotMessageReactionConfirmationPrompts(input: {
  actorName?: string;
  operatorOpenId?: string;
  intent: LarkReactionConfirmIntent;
  emoji: string;
  messageId: string;
  chatId?: string;
  locale?: Locale;
}): { prompt: string; agentPrompt: string } {
  const locale = input.locale ?? getActiveServerLocale();
  const actor = input.actorName?.trim() || tShared(locale, 'lark.reactionConfirm.defaultActor');
  const prompt = tShared(
    locale,
    input.intent === 'confirm' ? 'lark.reactionConfirm.prompt.confirm' : 'lark.reactionConfirm.prompt.reject',
    { actor, emoji: input.emoji }
  );
  const actorDetail = input.operatorOpenId && input.operatorOpenId !== actor
    ? `${actor} (${input.operatorOpenId})`
    : actor;
  const actionLine = input.intent === 'confirm'
    ? '用户在飞书机器人消息上添加了正向确认表情，表示确认/同意并允许继续推进。'
    : '用户在飞书机器人消息上添加了负向取消/拒绝表情，表示取消/拒绝该建议或待确认操作。';
  const guidanceLine = input.intent === 'confirm'
    ? '请将此视为用户在飞书侧的明确确认信号，直接按上下文继续执行下一步，无需再次要求重复确认。'
    : '请将此视为用户在飞书侧的明确取消/拒绝信号，停止执行待确认操作，并根据需要简短确认当前状态或等待进一步指示。';
  const agentPrompt = [
    actionLine,
    '',
    '[飞书表情确认信号]',
    `操作人：${actorDetail}`,
    `意图：${input.intent === 'confirm' ? 'confirm（确认/同意）' : 'reject（取消/拒绝）'}`,
    `表情：${input.emoji}`,
    `目标机器人消息 ID：${input.messageId}`,
    ...(input.chatId ? [`会话 Chat ID：${input.chatId}`] : []),
    '',
    guidanceLine
  ].join('\n');
  return { prompt, agentPrompt };
}

/** 限时的操作人展示名解析（最多等 1 秒，避免冷缓存阻塞反应处理）。 */
export async function resolveReactionActorName(input: {
  operatorOpenId?: string;
  allowedUsers?: readonly LarkAllowedUser[];
  service?: Partial<Pick<LarkCardService, 'getUserName'>>;
}): Promise<string | undefined> {
  const openId = input.operatorOpenId?.trim();
  if (!openId) return undefined;
  let resolved: string | undefined;
  if (typeof input.service?.getUserName === 'function') {
    let timer: NodeJS.Timeout | undefined;
    try {
      const name = await Promise.race([
        input.service.getUserName(openId).catch(() => ''),
        new Promise<string>(done => {
          timer = setTimeout(() => done(''), 1_000);
          timer.unref?.();
        })
      ]);
      resolved = name.trim() || undefined;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  if (!resolved) {
    resolved = input.allowedUsers?.find(user => user.openId === openId)?.name?.trim() || undefined;
  }
  return resolved;
}

/**
 * 确认/拒绝生效后，向目标机器人消息发送轻量线程/引用回执（best-effort）：
 * - 群聊优先使用 `replyInThread: true` 挂到线程下，若接口拒绝则自动回退普通引用回复；
 * - 私聊直接使用普通引用回复；
 * - 发出后立即登记到 `turnTracker.markOutboundMessage`（绝不登记为可确认消息），避免自激或套娃确认。
 */
export async function sendReactionConfirmationAck(input: {
  service?: Partial<Pick<LarkCardService, 'replyText'>>;
  turnTracker?: LarkTurnTracker;
  appId: string;
  messageId: string;
  chatType?: string;
  replyInThread?: boolean;
  actorName?: string;
  intent: LarkReactionConfirmIntent;
  emoji: string;
  locale?: Locale;
  log?: { warn(details: unknown, message?: string): void };
}): Promise<boolean> {
  if (typeof input.service?.replyText !== 'function') return false;
  const text = formatReactionConfirmationAckText({
    actorName: input.actorName,
    intent: input.intent,
    emoji: input.emoji,
    locale: input.locale
  });
  const idempotencyKey = larkReactionAckIdempotencyKey(input.appId, input.messageId, input.intent);
  const preferThread = input.chatType !== 'p2p' && (input.replyInThread !== false);
  try {
    const sent = await input.service.replyText({
      messageId: input.messageId,
      text,
      ...(preferThread ? { replyInThread: true } : {}),
      idempotencyKey
    });
    input.turnTracker?.markOutboundMessage(sent.messageId);
    return true;
  } catch (error) {
    if (preferThread) {
      try {
        const sent = await input.service.replyText({
          messageId: input.messageId,
          text,
          replyInThread: false,
          idempotencyKey: `${idempotencyKey.slice(0, 48)}-q`
        });
        input.turnTracker?.markOutboundMessage(sent.messageId);
        return true;
      } catch (fallbackError) {
        input.log?.warn(
          { error: fallbackError, messageId: input.messageId, appId: input.appId, emoji: input.emoji },
          '发送飞书表情确认回执失败（含线程回退）'
        );
        return false;
      }
    }
    input.log?.warn(
      { error, messageId: input.messageId, appId: input.appId, emoji: input.emoji },
      '发送飞书表情确认回执失败'
    );
    return false;
  }
}
