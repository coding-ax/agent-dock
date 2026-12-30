import { describe, expect, it } from 'vitest';
import { DEFAULT_LARK_EXPRESSIVE_CONFIG, type LarkExpressiveConfig } from '@agent-dock/agent-dock-shared';
import { LarkExpressiveGuard } from './expressive-policy.js';

describe('LarkExpressiveGuard', () => {
  it('enforces reaction allowlist, disabled chats, serious context, dedupe, cooldown, and 10-min rate limit', () => {
    let clock = 1_000_000;
    const guard = new LarkExpressiveGuard({ now: () => clock });
    const config: LarkExpressiveConfig = {
      ...DEFAULT_LARK_EXPRESSIVE_CONFIG,
      allowedReactionEmojis: ['THUMBSUP', 'OnIt', 'PARTY'],
      disabledChatIds: ['oc_muted'],
      reactionCooldownSeconds: 10,
      reactionMaxPer10Min: 2,
      dedupeWindowSeconds: 60
    };

    // Disabled chat
    expect(guard.checkReaction({
      appId: 'cli_1', chatId: 'oc_muted', messageId: 'om_1', emojiType: 'THUMBSUP', config
    })).toMatchObject({ allowed: false, code: 'GROUP_EXPRESSIVE_CHAT_DISABLED', statusCode: 403 });

    // Allowlist check
    expect(guard.checkReaction({
      appId: 'cli_1', chatId: 'oc_chat', messageId: 'om_1', emojiType: 'HEART', config
    })).toMatchObject({ allowed: false, code: 'GROUP_REACTION_EMOJI_NOT_ALLOWED', statusCode: 403 });

    // Serious context suppresses playful PARTY but allows restrained OnIt
    expect(guard.checkReaction({
      appId: 'cli_1', chatId: 'oc_chat', messageId: 'om_1', emojiType: 'PARTY',
      contextText: 'P0 线上故障：订单服务不可用', config
    })).toMatchObject({ allowed: false, code: 'GROUP_REACTION_SERIOUS_CONTEXT_BLOCKED', statusCode: 403 });

    expect(guard.checkReaction({
      appId: 'cli_1', chatId: 'oc_chat', messageId: 'om_1', emojiType: 'OnIt',
      contextText: 'P0 线上故障：订单服务不可用', config
    })).toEqual({ allowed: true });

    // Record first reaction
    guard.recordReaction({ appId: 'cli_1', chatId: 'oc_chat', messageId: 'om_1', emojiType: 'THUMBSUP', reactionId: 'rx_1', dedupeWindowSeconds: 60 });

    // Short-window dedupe returns idempotent deduplicated=true without cooldown rejection
    expect(guard.checkReaction({
      appId: 'cli_1', chatId: 'oc_chat', messageId: 'om_1', emojiType: 'THUMBSUP', config
    })).toEqual({ allowed: true, deduplicated: true, reactionId: 'rx_1' });

    // Different message within cooldown -> 429 cooldown
    clock += 5_000;
    expect(guard.checkReaction({
      appId: 'cli_1', chatId: 'oc_chat', messageId: 'om_2', emojiType: 'THUMBSUP', config
    })).toMatchObject({ allowed: false, code: 'GROUP_REACTION_COOLDOWN', statusCode: 429, retryAfterMs: 5_000 });

    // Advance past cooldown, add second reaction -> succeeds, third hits 10-min cap
    clock += 6_000;
    expect(guard.checkReaction({
      appId: 'cli_1', chatId: 'oc_chat', messageId: 'om_2', emojiType: 'THUMBSUP', config
    })).toEqual({ allowed: true });
    guard.recordReaction({ appId: 'cli_1', chatId: 'oc_chat', messageId: 'om_2', emojiType: 'THUMBSUP', reactionId: 'rx_2', dedupeWindowSeconds: 60 });

    clock += 15_000;
    expect(guard.checkReaction({
      appId: 'cli_1', chatId: 'oc_chat', messageId: 'om_3', emojiType: 'THUMBSUP', config
    })).toMatchObject({ allowed: false, code: 'GROUP_REACTION_RATE_LIMITED', statusCode: 429 });

    // Clearing reaction removes dedupe entry
    guard.clearReaction({ appId: 'cli_1', chatId: 'oc_chat', messageId: 'om_1', emojiType: 'THUMBSUP' });
    expect(guard.findRecordedReactionId({ appId: 'cli_1', chatId: 'oc_chat', messageId: 'om_1', emojiType: 'THUMBSUP' })).toBeUndefined();
  });

  it('enforces sticker opt-in, formal chat block, serious context block, dedupe, cooldown, and rate limit', () => {
    let clock = 2_000_000;
    const guard = new LarkExpressiveGuard({ now: () => clock });

    // Default opt-in off
    expect(guard.checkSticker({
      appId: 'cli_1', chatId: 'oc_chat', stickerKey: 'local:hash1', config: DEFAULT_LARK_EXPRESSIVE_CONFIG
    })).toMatchObject({ allowed: false, code: 'GROUP_STICKER_DISABLED', statusCode: 403 });

    const enabledConfig: LarkExpressiveConfig = {
      ...DEFAULT_LARK_EXPRESSIVE_CONFIG,
      stickersEnabled: true,
      stickerCooldownSeconds: 30,
      stickerMaxPer10Min: 2,
      dedupeWindowSeconds: 120
    };

    // Formal chat block
    expect(guard.checkSticker({
      appId: 'cli_1', chatId: 'oc_alert', chatName: '新加坡线上告警群', stickerKey: 'local:hash1', config: enabledConfig
    })).toMatchObject({ allowed: false, code: 'GROUP_STICKER_FORMAL_CHAT_BLOCKED', statusCode: 403 });

    // Serious context block
    expect(guard.checkSticker({
      appId: 'cli_1', chatId: 'oc_chat', chatName: '团队闲聊群', stickerKey: 'local:hash1',
      contextText: 'SEV0 outage: database crash and rollback required', config: enabledConfig
    })).toMatchObject({ allowed: false, code: 'GROUP_STICKER_SERIOUS_CONTEXT_BLOCKED', statusCode: 403 });

    // Casual chat allowed
    expect(guard.checkSticker({
      appId: 'cli_1', chatId: 'oc_chat', chatName: '团队闲聊群', stickerKey: 'local:hash1',
      contextText: '版本顺利上线啦！', config: enabledConfig
    })).toEqual({ allowed: true });
    guard.recordSticker({ appId: 'cli_1', chatId: 'oc_chat', stickerKey: 'local:hash1', messageId: 'om_stk1', dedupeWindowSeconds: 120 });

    // Same sticker inside dedupe window blocked even after cooldown
    clock += 40_000;
    expect(guard.checkSticker({
      appId: 'cli_1', chatId: 'oc_chat', chatName: '团队闲聊群', stickerKey: 'local:hash1', config: enabledConfig
    })).toMatchObject({ allowed: false, code: 'GROUP_STICKER_DUPLICATE', statusCode: 429 });

    // Different sticker after cooldown allowed
    expect(guard.checkSticker({
      appId: 'cli_1', chatId: 'oc_chat', chatName: '团队闲聊群', stickerKey: 'local:hash2', config: enabledConfig
    })).toEqual({ allowed: true });
    guard.recordSticker({ appId: 'cli_1', chatId: 'oc_chat', stickerKey: 'local:hash2', messageId: 'om_stk2', dedupeWindowSeconds: 120 });

    // Third sticker hits 10-min limit
    clock += 40_000;
    expect(guard.checkSticker({
      appId: 'cli_1', chatId: 'oc_chat', chatName: '团队闲聊群', stickerKey: 'local:hash3', config: enabledConfig
    })).toMatchObject({ allowed: false, code: 'GROUP_STICKER_RATE_LIMITED', statusCode: 429 });
  });
});
