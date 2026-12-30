import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LARK_EXPRESSIVE_CONFIG,
  isFormalLarkChatName,
  isPlayfulLarkReactionEmoji,
  isSeriousLarkContext,
  normalizeLarkExpressiveConfig,
  validateLarkExpressiveConfigInput
} from './lark-expressive.js';

describe('lark-expressive config & context classifiers', () => {
  it('uses safe restrained opt-in defaults for stickers and light-action protocol', () => {
    expect(DEFAULT_LARK_EXPRESSIVE_CONFIG).toEqual({
      proactiveReactionsEnabled: true,
      inlineEmotionsEnabled: true,
      stickersEnabled: false,
      lightActionProtocolEnabled: false,
      archiveObservedStickers: false,
      allowedReactionEmojis: [],
      disabledChatIds: [],
      disableStickersInFormalChats: true,
      suppressOnSeriousContext: true,
      reactionCooldownSeconds: 10,
      reactionMaxPer10Min: 12,
      stickerCooldownSeconds: 60,
      stickerMaxPer10Min: 3,
      dedupeWindowSeconds: 300,
      maxStickerSizeMb: 5
    });
  });

  it('normalizes legacy/partial expressive configs forgivingly', () => {
    const normalized = normalizeLarkExpressiveConfig({
      stickersEnabled: true,
      stickerDir: '  .agentdock/stickers  ',
      allowedReactionEmojis: ['fire', 'FIRE', '[赞]', 'invalid emoji'],
      disabledChatIds: ['oc_abc', 'not_a_chat', 'oc_abc'],
      maxStickerSizeMb: 999
    });
    expect(normalized.stickersEnabled).toBe(true);
    expect(normalized.stickerDir).toBe('.agentdock/stickers');
    expect(normalized.allowedReactionEmojis).toEqual(['Fire', 'THUMBSUP']);
    expect(normalized.disabledChatIds).toEqual(['oc_abc']);
    expect(normalized.maxStickerSizeMb).toBe(10);
  });

  it('validates expressive config input strictly and rejects invalid chat IDs, emojis, and bounds', () => {
    expect(validateLarkExpressiveConfigInput({ disabledChatIds: ['bad_chat'] })).toMatchObject({
      ok: false,
      field: 'disabledChatIds'
    });
    expect(validateLarkExpressiveConfigInput({ allowedReactionEmojis: ['非法 表情'] })).toMatchObject({
      ok: false,
      field: 'allowedReactionEmojis'
    });
    expect(validateLarkExpressiveConfigInput({ maxStickerSizeMb: 11 })).toMatchObject({
      ok: false,
      field: 'maxStickerSizeMb'
    });
    expect(validateLarkExpressiveConfigInput({ reactionCooldownSeconds: -1 })).toMatchObject({
      ok: false,
      field: 'reactionCooldownSeconds'
    });
    expect(validateLarkExpressiveConfigInput({ stickerDir: '/tmp/bad\0dir' })).toMatchObject({
      ok: false,
      field: 'stickerDir'
    });

    const valid = validateLarkExpressiveConfigInput({
      stickersEnabled: true,
      lightActionProtocolEnabled: true,
      stickerDir: '.agentdock/stickers',
      allowedReactionEmojis: ['[赞]', 'onit'],
      disabledChatIds: ['oc_prod_alert'],
      reactionCooldownSeconds: 15,
      maxStickerSizeMb: 8
    });
    expect(valid).toEqual({
      ok: true,
      config: {
        ...DEFAULT_LARK_EXPRESSIVE_CONFIG,
        stickersEnabled: true,
        lightActionProtocolEnabled: true,
        stickerDir: '.agentdock/stickers',
        allowedReactionEmojis: ['THUMBSUP', 'OnIt'],
        disabledChatIds: ['oc_prod_alert'],
        reactionCooldownSeconds: 15,
        maxStickerSizeMb: 8
      }
    });
  });

  it('identifies formal/alert/incident/review/announcement chats and avoids casual false positives', () => {
    for (const formal of [
      '线上告警群',
      'P0 故障应急战情室',
      '代码评审 Review',
      '全员公告群',
      'Production Incident Alerts',
      'Infra On-Call',
      'PR Review Channel',
      'Release Announcements'
    ]) {
      expect(isFormalLarkChatName(formal), formal).toBe(true);
    }

    for (const casual of ['周五咖啡小队', 'SG Frontend Hangout', '日常闲聊群', 'Design Sync']) {
      expect(isFormalLarkChatName(casual), casual).toBe(false);
    }
  });

  it('identifies serious/error contexts and distinguishes playful vs restrained reactions', () => {
    expect(isSeriousLarkContext('P0 线上故障：支付回调 502 error 导致服务宕机')).toBe(true);
    expect(isSeriousLarkContext('SEV1 outage detected in Singapore region')).toBe(true);
    expect(isSeriousLarkContext('请评估本次紧急回滚方案，避免数据丢失')).toBe(true);
    expect(isSeriousLarkContext('今天午饭去哪里吃？顺便看下 PR')).toBe(false);

    expect(isPlayfulLarkReactionEmoji('PARTY')).toBe(true);
    expect(isPlayfulLarkReactionEmoji('LAUGH')).toBe(true);
    expect(isPlayfulLarkReactionEmoji('OnIt')).toBe(false);
    expect(isPlayfulLarkReactionEmoji('THUMBSUP')).toBe(false);
    expect(isPlayfulLarkReactionEmoji('DONE')).toBe(false);
  });
});
