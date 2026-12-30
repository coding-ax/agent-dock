import {
  isFormalLarkChatName,
  isPlayfulLarkReactionEmoji,
  isSeriousLarkContext,
  type LarkExpressiveConfig
} from '@agent-dock/agent-dock-shared';

/**
 * 飞书出站主动表情（reaction）与表情包（sticker）运行期护栏（Issue #219）：
 * - 按群禁用名单（disabledChatIds）与正式群（告警/故障/评审/公告）自动禁表情包；
 * - 严重报错/故障上下文抑制表情包与玩梗表情；
 * - 允许表情白名单（allowedReactionEmojis）；
 * - 冷却时间（cooldown）、10 分钟滑动窗口限频（rate limit）与短窗口去重（dedupe）。
 */

const RATE_WINDOW_MS = 10 * 60 * 1_000;
const MAX_TRACKED_KEYS = 2_000;

export interface ReactionGuardCheckInput {
  appId: string;
  chatId: string;
  chatName?: string;
  messageId: string;
  emojiType: string;
  contextText?: string;
  config: LarkExpressiveConfig;
}

export type ReactionGuardCheckResult =
  | { allowed: true; deduplicated?: false }
  | { allowed: true; deduplicated: true; reactionId?: string }
  | { allowed: false; code: string; statusCode: number; message: string; retryAfterMs?: number };

export interface StickerGuardCheckInput {
  appId: string;
  chatId: string;
  chatName?: string;
  stickerKey: string;
  contextText?: string;
  config: LarkExpressiveConfig;
}

export type StickerGuardCheckResult =
  | { allowed: true }
  | { allowed: false; code: string; statusCode: number; message: string; retryAfterMs?: number };

interface RecordedReaction {
  reactionId?: string;
  recordedAt: number;
  expiresAt: number;
}

interface RecordedSticker {
  messageId?: string;
  recordedAt: number;
  expiresAt: number;
}

export class LarkExpressiveGuard {
  private readonly reactionHistoryByChat = new Map<string, number[]>();
  private readonly stickerHistoryByChat = new Map<string, number[]>();
  private readonly reactionDedupe = new Map<string, RecordedReaction>();
  private readonly stickerDedupe = new Map<string, RecordedSticker>();
  private readonly now: () => number;

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? (() => Date.now());
  }

  private chatScopeKey(appId: string, chatId: string) {
    return `${appId}\0${chatId}`;
  }

  private reactionKey(appId: string, chatId: string, messageId: string, emojiType: string) {
    return `${appId}\0${chatId}\0${messageId}\0${emojiType.toLowerCase()}`;
  }

  private stickerDedupeKey(appId: string, chatId: string, stickerKey: string) {
    return `${appId}\0${chatId}\0${stickerKey.toLowerCase()}`;
  }

  private pruneWindow(timestamps: number[] | undefined, nowMs: number): number[] {
    if (!timestamps?.length) return [];
    const cutoff = nowMs - RATE_WINDOW_MS;
    return timestamps.filter(ts => ts > cutoff);
  }

  private boundMap<K, V>(map: Map<K, V>) {
    while (map.size > MAX_TRACKED_KEYS) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  checkReaction(input: ReactionGuardCheckInput): ReactionGuardCheckResult {
    const nowMs = this.now();
    const { config } = input;

    if (!config.proactiveReactionsEnabled) {
      return {
        allowed: false,
        code: 'GROUP_REACTION_DISABLED',
        statusCode: 403,
        message: '当前飞书机器人的主动表情回应（group react）已被管理员关闭。'
      };
    }

    if (config.disabledChatIds.includes(input.chatId)) {
      return {
        allowed: false,
        code: 'GROUP_EXPRESSIVE_CHAT_DISABLED',
        statusCode: 403,
        message: `当前群（${input.chatId}）在管理员禁用列表中，已禁止主动添加表情回应。`
      };
    }

    if (config.allowedReactionEmojis.length > 0) {
      const targetLower = input.emojiType.toLowerCase();
      const permitted = config.allowedReactionEmojis.some(code => code.toLowerCase() === targetLower);
      if (!permitted) {
        return {
          allowed: false,
          code: 'GROUP_REACTION_EMOJI_NOT_ALLOWED',
          statusCode: 403,
          message: `表情「${input.emojiType}」不在当前机器人的允许列表中。允许的表情：${config.allowedReactionEmojis.join('、')}。`
        };
      }
    }

    const dedupeKey = this.reactionKey(input.appId, input.chatId, input.messageId, input.emojiType);
    const existing = this.reactionDedupe.get(dedupeKey);
    if (existing) {
      if (existing.expiresAt > nowMs) {
        return {
          allowed: true,
          deduplicated: true,
          ...(existing.reactionId ? { reactionId: existing.reactionId } : {})
        };
      }
      this.reactionDedupe.delete(dedupeKey);
    }

    if (config.suppressOnSeriousContext && isSeriousLarkContext(input.contextText) && isPlayfulLarkReactionEmoji(input.emojiType)) {
      return {
        allowed: false,
        code: 'GROUP_REACTION_SERIOUS_CONTEXT_BLOCKED',
        statusCode: 403,
        message: `当前消息涉及故障、报错或严肃场景，已抑制玩梗/庆祝类表情「${input.emojiType}」；如需确认请使用克制表情（如 OnIt、THUMBSUP、OK、DONE）。`
      };
    }

    const chatKey = this.chatScopeKey(input.appId, input.chatId);
    const recent = this.pruneWindow(this.reactionHistoryByChat.get(chatKey), nowMs);
    this.reactionHistoryByChat.set(chatKey, recent);

    const cooldownMs = config.reactionCooldownSeconds * 1_000;
    const latest = recent.at(-1);
    if (cooldownMs > 0 && latest !== undefined && nowMs - latest < cooldownMs) {
      const retryAfterMs = Math.max(1, cooldownMs - (nowMs - latest));
      return {
        allowed: false,
        code: 'GROUP_REACTION_COOLDOWN',
        statusCode: 429,
        message: `当前群主动表情处于冷却中，请 ${Math.ceil(retryAfterMs / 1000)} 秒后再试。`,
        retryAfterMs
      };
    }

    if (recent.length >= config.reactionMaxPer10Min) {
      const oldestInWindow = recent[0]!;
      const retryAfterMs = Math.max(1, RATE_WINDOW_MS - (nowMs - oldestInWindow));
      return {
        allowed: false,
        code: 'GROUP_REACTION_RATE_LIMITED',
        statusCode: 429,
        message: `当前群 10 分钟内主动表情已达上限（${config.reactionMaxPer10Min} 次），已触发限流保护。`,
        retryAfterMs
      };
    }

    return { allowed: true };
  }

  recordReaction(input: {
    appId: string;
    chatId: string;
    messageId: string;
    emojiType: string;
    reactionId?: string;
    dedupeWindowSeconds: number;
  }): void {
    const nowMs = this.now();
    const chatKey = this.chatScopeKey(input.appId, input.chatId);
    const recent = this.pruneWindow(this.reactionHistoryByChat.get(chatKey), nowMs);
    recent.push(nowMs);
    this.reactionHistoryByChat.set(chatKey, recent);
    this.boundMap(this.reactionHistoryByChat);

    const dedupeKey = this.reactionKey(input.appId, input.chatId, input.messageId, input.emojiType);
    const dedupeMs = Math.max(0, input.dedupeWindowSeconds) * 1_000;
    this.reactionDedupe.set(dedupeKey, {
      ...(input.reactionId ? { reactionId: input.reactionId } : {}),
      recordedAt: nowMs,
      expiresAt: dedupeMs > 0 ? nowMs + dedupeMs : nowMs
    });
    this.boundMap(this.reactionDedupe);
  }

  findRecordedReactionId(input: {
    appId: string;
    chatId: string;
    messageId: string;
    emojiType: string;
  }): string | undefined {
    const dedupeKey = this.reactionKey(input.appId, input.chatId, input.messageId, input.emojiType);
    return this.reactionDedupe.get(dedupeKey)?.reactionId;
  }

  clearReaction(input: {
    appId: string;
    chatId: string;
    messageId: string;
    emojiType: string;
  }): void {
    const dedupeKey = this.reactionKey(input.appId, input.chatId, input.messageId, input.emojiType);
    this.reactionDedupe.delete(dedupeKey);
  }

  checkSticker(input: StickerGuardCheckInput): StickerGuardCheckResult {
    const nowMs = this.now();
    const { config } = input;

    if (!config.stickersEnabled) {
      return {
        allowed: false,
        code: 'GROUP_STICKER_DISABLED',
        statusCode: 403,
        message: '当前飞书机器人的表情包出站能力未开启（默认关闭，请在机器人设置中显式开启）。'
      };
    }

    if (config.disabledChatIds.includes(input.chatId)) {
      return {
        allowed: false,
        code: 'GROUP_EXPRESSIVE_CHAT_DISABLED',
        statusCode: 403,
        message: `当前群（${input.chatId}）在管理员禁用列表中，已禁止发送表情包。`
      };
    }

    if (config.disableStickersInFormalChats && isFormalLarkChatName(input.chatName)) {
      return {
        allowed: false,
        code: 'GROUP_STICKER_FORMAL_CHAT_BLOCKED',
        statusCode: 403,
        message: `当前群「${input.chatName}」属于告警/故障/评审/公告类正式群，护栏默认禁止发送表情包。`
      };
    }

    if (config.suppressOnSeriousContext && isSeriousLarkContext(input.contextText)) {
      return {
        allowed: false,
        code: 'GROUP_STICKER_SERIOUS_CONTEXT_BLOCKED',
        statusCode: 403,
        message: '当前上下文涉及报错、故障或严肃场景，护栏已自动抑制表情包发送。'
      };
    }

    const dedupeMs = Math.max(0, config.dedupeWindowSeconds) * 1_000;
    const dedupeKey = this.stickerDedupeKey(input.appId, input.chatId, input.stickerKey);
    const existing = this.stickerDedupe.get(dedupeKey);
    if (existing) {
      if (dedupeMs > 0 && existing.expiresAt > nowMs) {
        const retryAfterMs = Math.max(1, existing.expiresAt - nowMs);
        return {
          allowed: false,
          code: 'GROUP_STICKER_DUPLICATE',
          statusCode: 429,
          message: `短时间窗口内已在当前群发送过同一表情包，请 ${Math.ceil(retryAfterMs / 1000)} 秒后再试或更换其他表情包。`,
          retryAfterMs
        };
      }
      this.stickerDedupe.delete(dedupeKey);
    }

    const chatKey = this.chatScopeKey(input.appId, input.chatId);
    const recent = this.pruneWindow(this.stickerHistoryByChat.get(chatKey), nowMs);
    this.stickerHistoryByChat.set(chatKey, recent);

    const cooldownMs = config.stickerCooldownSeconds * 1_000;
    const latest = recent.at(-1);
    if (cooldownMs > 0 && latest !== undefined && nowMs - latest < cooldownMs) {
      const retryAfterMs = Math.max(1, cooldownMs - (nowMs - latest));
      return {
        allowed: false,
        code: 'GROUP_STICKER_COOLDOWN',
        statusCode: 429,
        message: `当前群表情包处于冷却中，请 ${Math.ceil(retryAfterMs / 1000)} 秒后再试。`,
        retryAfterMs
      };
    }

    if (recent.length >= config.stickerMaxPer10Min) {
      const oldestInWindow = recent[0]!;
      const retryAfterMs = Math.max(1, RATE_WINDOW_MS - (nowMs - oldestInWindow));
      return {
        allowed: false,
        code: 'GROUP_STICKER_RATE_LIMITED',
        statusCode: 429,
        message: `当前群 10 分钟内表情包发送已达上限（${config.stickerMaxPer10Min} 次），已触发限流保护。`,
        retryAfterMs
      };
    }

    return { allowed: true };
  }

  recordSticker(input: {
    appId: string;
    chatId: string;
    stickerKey: string;
    messageId?: string;
    dedupeWindowSeconds: number;
  }): void {
    const nowMs = this.now();
    const chatKey = this.chatScopeKey(input.appId, input.chatId);
    const recent = this.pruneWindow(this.stickerHistoryByChat.get(chatKey), nowMs);
    recent.push(nowMs);
    this.stickerHistoryByChat.set(chatKey, recent);
    this.boundMap(this.stickerHistoryByChat);

    const dedupeMs = Math.max(0, input.dedupeWindowSeconds) * 1_000;
    if (dedupeMs > 0) {
      const dedupeKey = this.stickerDedupeKey(input.appId, input.chatId, input.stickerKey);
      this.stickerDedupe.set(dedupeKey, {
        ...(input.messageId ? { messageId: input.messageId } : {}),
        recordedAt: nowMs,
        expiresAt: nowMs + dedupeMs
      });
      this.boundMap(this.stickerDedupe);
    }
  }

  clear(): void {
    this.reactionHistoryByChat.clear();
    this.stickerHistoryByChat.clear();
    this.reactionDedupe.clear();
    this.stickerDedupe.clear();
  }
}
