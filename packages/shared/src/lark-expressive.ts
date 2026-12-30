import { resolveLarkReactionEmojiInput } from './lark-inline-emotion.js';

/**
 * 飞书机器人出站表达能力（主动回应 reaction / 原生行内表情 / 表情包库 / 轻动作协议）配置与护栏规则。
 *
 * 设计红线（Issue #219）：
 * - 收到消息的默认确认表情（`ackReactionEmoji`）继续保持专业克制的单个 `OnIt`，不受本模块影响；
 * - 表情包出站与轻动作协议默认关闭（opt-in），不影响存量纯文本/图片发送和自动回复；
 * - 告警/故障/评审/公告类正式群默认禁用表情包；严重报错/故障上下文自动抑制表情包与玩梗类表情；
 * - 所有配置项均持有真实具体生效值，禁止虚拟「默认 / 跟随默认」选项。
 */

export const MAX_LARK_EXPRESSIVE_ALLOWED_EMOJIS = 50;
export const MAX_LARK_EXPRESSIVE_DISABLED_CHATS = 100;
export const MIN_LARK_STICKER_SIZE_MB = 1;
/** 飞书 `im/v1/images` 接口硬上限为 10 MB。 */
export const MAX_LARK_STICKER_SIZE_MB = 10;
export const DEFAULT_LARK_STICKER_SIZE_MB = 5;

export interface LarkExpressiveConfig {
  /** 是否允许 Agent 通过 `group react` 主动对消息添加/取消表情回应（需同时开启群工具发送权限）。 */
  proactiveReactionsEnabled: boolean;
  /** 出站富文本是否将已知 `[捂脸]` / `[赞]` 编码为飞书原生 `emotion` 节点（不支持时自动回退 Unicode）。 */
  inlineEmotionsEnabled: boolean;
  /** 是否允许 Agent 搜索并发送表情包（本地表情包库 + 已归档原生 sticker 重发；默认关闭，opt-in）。 */
  stickersEnabled: boolean;
  /** 是否启用护栏式「轻动作协议」提示（允许模型按语境选择纯文本 / 仅贴表情 / 文本+1张表情包；自动回复默认关闭，opt-in）。 */
  lightActionProtocolEnabled: boolean;
  /** 本地表情包目录路径（绝对路径，或相对机器人工作区的子路径，如 `.agentdock/stickers`）。 */
  stickerDir?: string;
  /** 是否在标准机器人入站收到原生 `sticker` 消息时自动归档其 `file_key` 供后续重发（默认关闭，opt-in）。 */
  archiveObservedStickers: boolean;
  /** 允许主动添加的 reaction `emoji_type` 白名单；空数组表示允许全部合法飞书官方表情代码。 */
  allowedReactionEmojis: string[];
  /** 禁用主动表情回应与表情包发送的群 `chat_id`（`oc_*`）黑名单。 */
  disabledChatIds: string[];
  /** 告警 / 故障 / 评审 / 公告等正式群自动禁用表情包（默认开启）。 */
  disableStickersInFormalChats: boolean;
  /** 严重报错 / 事故 / 生产异常上下文自动抑制表情包与玩梗表情（默认开启）。 */
  suppressOnSeriousContext: boolean;
  /** 同一群主动 reaction 最小冷却秒数（0–3600，默认 10 秒）。 */
  reactionCooldownSeconds: number;
  /** 同一群 10 分钟内主动 reaction 上限（1–100，默认 12 次）。 */
  reactionMaxPer10Min: number;
  /** 同一群表情包最小冷却秒数（0–3600，默认 60 秒）。 */
  stickerCooldownSeconds: number;
  /** 同一群 10 分钟内表情包上限（1–50，默认 3 次）。 */
  stickerMaxPer10Min: number;
  /** 短窗口去重秒数（同消息同表情 / 同群同表情包，0–3600，默认 300 秒）。 */
  dedupeWindowSeconds: number;
  /** 本地表情包单文件体积上限 MB（1–10，默认 5 MB）。 */
  maxStickerSizeMb: number;
}

export interface LarkExpressiveConfigInput {
  proactiveReactionsEnabled?: boolean;
  inlineEmotionsEnabled?: boolean;
  stickersEnabled?: boolean;
  lightActionProtocolEnabled?: boolean;
  stickerDir?: string | null;
  archiveObservedStickers?: boolean;
  allowedReactionEmojis?: string[];
  disabledChatIds?: string[];
  disableStickersInFormalChats?: boolean;
  suppressOnSeriousContext?: boolean;
  reactionCooldownSeconds?: number;
  reactionMaxPer10Min?: number;
  stickerCooldownSeconds?: number;
  stickerMaxPer10Min?: number;
  dedupeWindowSeconds?: number;
  maxStickerSizeMb?: number;
}

export const DEFAULT_LARK_EXPRESSIVE_CONFIG: LarkExpressiveConfig = {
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
  maxStickerSizeMb: DEFAULT_LARK_STICKER_SIZE_MB
};

const clampInt = (value: unknown, min: number, max: number, fallback: number): number => {
  const num = Number(value);
  if (!Number.isFinite(num) || !Number.isInteger(num)) return fallback;
  return Math.min(max, Math.max(min, num));
};

const normalizeChatIdsForgiving = (value: unknown): string[] => {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || !trimmed.startsWith('oc_') || !/^oc_[A-Za-z0-9_-]+$/.test(trimmed)) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= MAX_LARK_EXPRESSIVE_DISABLED_CHATS) break;
  }
  return out;
};

const normalizeAllowedEmojisForgiving = (value: unknown): string[] => {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const normalized = resolveLarkReactionEmojiInput(item);
    if (!normalized) continue;
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(normalized);
    if (out.length >= MAX_LARK_EXPRESSIVE_ALLOWED_EMOJIS) break;
  }
  return out;
};

const normalizeStickerDirForgiving = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes('\0')) return undefined;
  return trimmed;
};

/** 容错归一化（用于读库、前端回显、旧配置平滑兼容）。 */
export function normalizeLarkExpressiveConfig(
  input?: LarkExpressiveConfigInput | null,
  fallback: LarkExpressiveConfig = DEFAULT_LARK_EXPRESSIVE_CONFIG
): LarkExpressiveConfig {
  const base: LarkExpressiveConfig = {
    proactiveReactionsEnabled: typeof fallback.proactiveReactionsEnabled === 'boolean'
      ? fallback.proactiveReactionsEnabled
      : DEFAULT_LARK_EXPRESSIVE_CONFIG.proactiveReactionsEnabled,
    inlineEmotionsEnabled: typeof fallback.inlineEmotionsEnabled === 'boolean'
      ? fallback.inlineEmotionsEnabled
      : DEFAULT_LARK_EXPRESSIVE_CONFIG.inlineEmotionsEnabled,
    stickersEnabled: typeof fallback.stickersEnabled === 'boolean'
      ? fallback.stickersEnabled
      : DEFAULT_LARK_EXPRESSIVE_CONFIG.stickersEnabled,
    lightActionProtocolEnabled: typeof fallback.lightActionProtocolEnabled === 'boolean'
      ? fallback.lightActionProtocolEnabled
      : DEFAULT_LARK_EXPRESSIVE_CONFIG.lightActionProtocolEnabled,
    ...(normalizeStickerDirForgiving(fallback.stickerDir)
      ? { stickerDir: normalizeStickerDirForgiving(fallback.stickerDir) }
      : {}),
    archiveObservedStickers: typeof fallback.archiveObservedStickers === 'boolean'
      ? fallback.archiveObservedStickers
      : DEFAULT_LARK_EXPRESSIVE_CONFIG.archiveObservedStickers,
    allowedReactionEmojis: normalizeAllowedEmojisForgiving(fallback.allowedReactionEmojis),
    disabledChatIds: normalizeChatIdsForgiving(fallback.disabledChatIds),
    disableStickersInFormalChats: typeof fallback.disableStickersInFormalChats === 'boolean'
      ? fallback.disableStickersInFormalChats
      : DEFAULT_LARK_EXPRESSIVE_CONFIG.disableStickersInFormalChats,
    suppressOnSeriousContext: typeof fallback.suppressOnSeriousContext === 'boolean'
      ? fallback.suppressOnSeriousContext
      : DEFAULT_LARK_EXPRESSIVE_CONFIG.suppressOnSeriousContext,
    reactionCooldownSeconds: clampInt(fallback.reactionCooldownSeconds, 0, 3600, DEFAULT_LARK_EXPRESSIVE_CONFIG.reactionCooldownSeconds),
    reactionMaxPer10Min: clampInt(fallback.reactionMaxPer10Min, 1, 100, DEFAULT_LARK_EXPRESSIVE_CONFIG.reactionMaxPer10Min),
    stickerCooldownSeconds: clampInt(fallback.stickerCooldownSeconds, 0, 3600, DEFAULT_LARK_EXPRESSIVE_CONFIG.stickerCooldownSeconds),
    stickerMaxPer10Min: clampInt(fallback.stickerMaxPer10Min, 1, 50, DEFAULT_LARK_EXPRESSIVE_CONFIG.stickerMaxPer10Min),
    dedupeWindowSeconds: clampInt(fallback.dedupeWindowSeconds, 0, 3600, DEFAULT_LARK_EXPRESSIVE_CONFIG.dedupeWindowSeconds),
    maxStickerSizeMb: clampInt(fallback.maxStickerSizeMb, MIN_LARK_STICKER_SIZE_MB, MAX_LARK_STICKER_SIZE_MB, DEFAULT_LARK_EXPRESSIVE_CONFIG.maxStickerSizeMb)
  };
  if (!input || typeof input !== 'object') return base;
  const stickerDir = input.stickerDir === undefined
    ? base.stickerDir
    : input.stickerDir === null
      ? undefined
      : normalizeStickerDirForgiving(input.stickerDir);
  return {
    proactiveReactionsEnabled: typeof input.proactiveReactionsEnabled === 'boolean' ? input.proactiveReactionsEnabled : base.proactiveReactionsEnabled,
    inlineEmotionsEnabled: typeof input.inlineEmotionsEnabled === 'boolean' ? input.inlineEmotionsEnabled : base.inlineEmotionsEnabled,
    stickersEnabled: typeof input.stickersEnabled === 'boolean' ? input.stickersEnabled : base.stickersEnabled,
    lightActionProtocolEnabled: typeof input.lightActionProtocolEnabled === 'boolean' ? input.lightActionProtocolEnabled : base.lightActionProtocolEnabled,
    ...(stickerDir ? { stickerDir } : {}),
    archiveObservedStickers: typeof input.archiveObservedStickers === 'boolean' ? input.archiveObservedStickers : base.archiveObservedStickers,
    allowedReactionEmojis: input.allowedReactionEmojis === undefined
      ? [...base.allowedReactionEmojis]
      : normalizeAllowedEmojisForgiving(input.allowedReactionEmojis),
    disabledChatIds: input.disabledChatIds === undefined
      ? [...base.disabledChatIds]
      : normalizeChatIdsForgiving(input.disabledChatIds),
    disableStickersInFormalChats: typeof input.disableStickersInFormalChats === 'boolean' ? input.disableStickersInFormalChats : base.disableStickersInFormalChats,
    suppressOnSeriousContext: typeof input.suppressOnSeriousContext === 'boolean' ? input.suppressOnSeriousContext : base.suppressOnSeriousContext,
    reactionCooldownSeconds: input.reactionCooldownSeconds === undefined
      ? base.reactionCooldownSeconds
      : clampInt(input.reactionCooldownSeconds, 0, 3600, base.reactionCooldownSeconds),
    reactionMaxPer10Min: input.reactionMaxPer10Min === undefined
      ? base.reactionMaxPer10Min
      : clampInt(input.reactionMaxPer10Min, 1, 100, base.reactionMaxPer10Min),
    stickerCooldownSeconds: input.stickerCooldownSeconds === undefined
      ? base.stickerCooldownSeconds
      : clampInt(input.stickerCooldownSeconds, 0, 3600, base.stickerCooldownSeconds),
    stickerMaxPer10Min: input.stickerMaxPer10Min === undefined
      ? base.stickerMaxPer10Min
      : clampInt(input.stickerMaxPer10Min, 1, 50, base.stickerMaxPer10Min),
    dedupeWindowSeconds: input.dedupeWindowSeconds === undefined
      ? base.dedupeWindowSeconds
      : clampInt(input.dedupeWindowSeconds, 0, 3600, base.dedupeWindowSeconds),
    maxStickerSizeMb: input.maxStickerSizeMb === undefined
      ? base.maxStickerSizeMb
      : clampInt(input.maxStickerSizeMb, MIN_LARK_STICKER_SIZE_MB, MAX_LARK_STICKER_SIZE_MB, base.maxStickerSizeMb)
  };
}

export type LarkExpressiveConfigValidation =
  | { ok: true; config: LarkExpressiveConfig }
  | { ok: false; field: string; message: string };

function validateIntField(
  value: unknown,
  field: string,
  min: number,
  max: number,
  fallback: number
): { ok: true; value: number } | { ok: false; field: string; message: string } {
  if (value === undefined) return { ok: true, value: fallback };
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    return { ok: false, field, message: `${field} must be an integer between ${min} and ${max}` };
  }
  return { ok: true, value };
}

/** 严格校验写入配置（API 保存 / CLI 配置写入用）。 */
export function validateLarkExpressiveConfigInput(
  input: unknown,
  fallback: LarkExpressiveConfig = DEFAULT_LARK_EXPRESSIVE_CONFIG
): LarkExpressiveConfigValidation {
  const base = normalizeLarkExpressiveConfig(fallback);
  if (input === undefined) return { ok: true, config: base };
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, field: 'expressive', message: 'expressive must be an object' };
  }
  const raw = input as Record<string, unknown>;

  const boolFields = [
    'proactiveReactionsEnabled',
    'inlineEmotionsEnabled',
    'stickersEnabled',
    'lightActionProtocolEnabled',
    'archiveObservedStickers',
    'disableStickersInFormalChats',
    'suppressOnSeriousContext'
  ] as const;
  for (const field of boolFields) {
    if (raw[field] !== undefined && typeof raw[field] !== 'boolean') {
      return { ok: false, field, message: `expressive.${field} must be a boolean` };
    }
  }

  let stickerDir = base.stickerDir;
  if (raw.stickerDir !== undefined) {
    if (raw.stickerDir === null || raw.stickerDir === '') {
      stickerDir = undefined;
    } else if (typeof raw.stickerDir !== 'string') {
      return { ok: false, field: 'stickerDir', message: 'expressive.stickerDir must be a string' };
    } else {
      const trimmed = raw.stickerDir.trim();
      if (trimmed.includes('\0') || /[\r\n]/.test(trimmed)) {
        return { ok: false, field: 'stickerDir', message: 'expressive.stickerDir contains invalid control characters' };
      }
      stickerDir = trimmed || undefined;
    }
  }

  let allowedReactionEmojis = [...base.allowedReactionEmojis];
  if (raw.allowedReactionEmojis !== undefined) {
    if (!Array.isArray(raw.allowedReactionEmojis)) {
      return { ok: false, field: 'allowedReactionEmojis', message: 'expressive.allowedReactionEmojis must be an array of emoji codes' };
    }
    const seen = new Set<string>();
    const nextEmojis: string[] = [];
    for (const item of raw.allowedReactionEmojis) {
      if (typeof item !== 'string') {
        return { ok: false, field: 'allowedReactionEmojis', message: 'expressive.allowedReactionEmojis items must be strings' };
      }
      const normalized = resolveLarkReactionEmojiInput(item);
      if (normalized === undefined) {
        return { ok: false, field: 'allowedReactionEmojis', message: `Unsupported emoji in expressive.allowedReactionEmojis: ${item}` };
      }
      if (!normalized) continue;
      const key = normalized.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      nextEmojis.push(normalized);
      if (nextEmojis.length > MAX_LARK_EXPRESSIVE_ALLOWED_EMOJIS) {
        return {
          ok: false,
          field: 'allowedReactionEmojis',
          message: `expressive.allowedReactionEmojis supports at most ${MAX_LARK_EXPRESSIVE_ALLOWED_EMOJIS} emojis`
        };
      }
    }
    allowedReactionEmojis = nextEmojis;
  }

  let disabledChatIds = [...base.disabledChatIds];
  if (raw.disabledChatIds !== undefined) {
    if (!Array.isArray(raw.disabledChatIds)) {
      return { ok: false, field: 'disabledChatIds', message: 'expressive.disabledChatIds must be an array of oc_* chat IDs' };
    }
    const seen = new Set<string>();
    const nextChats: string[] = [];
    for (const item of raw.disabledChatIds) {
      if (typeof item !== 'string') {
        return { ok: false, field: 'disabledChatIds', message: 'expressive.disabledChatIds items must be strings' };
      }
      const trimmed = item.trim();
      if (!trimmed) continue;
      if (!/^oc_[A-Za-z0-9_-]+$/.test(trimmed)) {
        return { ok: false, field: 'disabledChatIds', message: `Invalid chat ID in expressive.disabledChatIds (must start with oc_): ${trimmed}` };
      }
      if (seen.has(trimmed)) continue;
      seen.add(trimmed);
      nextChats.push(trimmed);
      if (nextChats.length > MAX_LARK_EXPRESSIVE_DISABLED_CHATS) {
        return {
          ok: false,
          field: 'disabledChatIds',
          message: `expressive.disabledChatIds supports at most ${MAX_LARK_EXPRESSIVE_DISABLED_CHATS} chats`
        };
      }
    }
    disabledChatIds = nextChats;
  }

  const reactionCooldownSeconds = validateIntField(raw.reactionCooldownSeconds, 'reactionCooldownSeconds', 0, 3600, base.reactionCooldownSeconds);
  if (!reactionCooldownSeconds.ok) return reactionCooldownSeconds;
  const reactionMaxPer10Min = validateIntField(raw.reactionMaxPer10Min, 'reactionMaxPer10Min', 1, 100, base.reactionMaxPer10Min);
  if (!reactionMaxPer10Min.ok) return reactionMaxPer10Min;
  const stickerCooldownSeconds = validateIntField(raw.stickerCooldownSeconds, 'stickerCooldownSeconds', 0, 3600, base.stickerCooldownSeconds);
  if (!stickerCooldownSeconds.ok) return stickerCooldownSeconds;
  const stickerMaxPer10Min = validateIntField(raw.stickerMaxPer10Min, 'stickerMaxPer10Min', 1, 50, base.stickerMaxPer10Min);
  if (!stickerMaxPer10Min.ok) return stickerMaxPer10Min;
  const dedupeWindowSeconds = validateIntField(raw.dedupeWindowSeconds, 'dedupeWindowSeconds', 0, 3600, base.dedupeWindowSeconds);
  if (!dedupeWindowSeconds.ok) return dedupeWindowSeconds;
  const maxStickerSizeMb = validateIntField(
    raw.maxStickerSizeMb,
    'maxStickerSizeMb',
    MIN_LARK_STICKER_SIZE_MB,
    MAX_LARK_STICKER_SIZE_MB,
    base.maxStickerSizeMb
  );
  if (!maxStickerSizeMb.ok) return maxStickerSizeMb;

  return {
    ok: true,
    config: {
      proactiveReactionsEnabled: (raw.proactiveReactionsEnabled as boolean | undefined) ?? base.proactiveReactionsEnabled,
      inlineEmotionsEnabled: (raw.inlineEmotionsEnabled as boolean | undefined) ?? base.inlineEmotionsEnabled,
      stickersEnabled: (raw.stickersEnabled as boolean | undefined) ?? base.stickersEnabled,
      lightActionProtocolEnabled: (raw.lightActionProtocolEnabled as boolean | undefined) ?? base.lightActionProtocolEnabled,
      ...(stickerDir ? { stickerDir } : {}),
      archiveObservedStickers: (raw.archiveObservedStickers as boolean | undefined) ?? base.archiveObservedStickers,
      allowedReactionEmojis,
      disabledChatIds,
      disableStickersInFormalChats: (raw.disableStickersInFormalChats as boolean | undefined) ?? base.disableStickersInFormalChats,
      suppressOnSeriousContext: (raw.suppressOnSeriousContext as boolean | undefined) ?? base.suppressOnSeriousContext,
      reactionCooldownSeconds: reactionCooldownSeconds.value,
      reactionMaxPer10Min: reactionMaxPer10Min.value,
      stickerCooldownSeconds: stickerCooldownSeconds.value,
      stickerMaxPer10Min: stickerMaxPer10Min.value,
      dedupeWindowSeconds: dedupeWindowSeconds.value,
      maxStickerSizeMb: maxStickerSizeMb.value
    }
  };
}

/** 正式/严肃群名称匹配（告警、故障、事故、值守、评审、公告、审批、合规）。 */
const FORMAL_CHAT_NAME_RE = /(?:^|[\s_\-[\]【】()（）/·-])(?:alert|alerts|incident|incidents|oncall|on-call|outage|sev[0-2]|p[01]|war[\s-]?room|postmortem|review|reviews|code[\s-]?review|pr[\s-]?review|announcement|announcements|notice|broadcast|compliance|security|audit|prod(?:uction)?[\s-]?ops)(?:$|[\s_\-[\]【】()（）/·-])|告警|报警|故障|事故|应急|值守|值班|战情|复盘|评审|公告|通告|全员|审批|风控|合规|审计|封网/i;

export function isFormalLarkChatName(chatName: string | undefined): boolean {
  const trimmed = chatName?.trim();
  if (!trimmed) return false;
  return FORMAL_CHAT_NAME_RE.test(trimmed);
}

/** 严重/错误/故障语境匹配：命中时默认抑制表情包与玩梗表情，避免在不合时宜的语境卖萌或发图。 */
const SERIOUS_CONTEXT_RE = /\b(?:sev[0-2]|p[01]|incident|outage|downtime|critical|fatal|panic|oom|crash(?:ed|ing)?|rollback|data\s+loss|security\s+(?:breach|incident|vulnerability)|cve-\d{4}-\d+|unauthorized|5\d\d\s+error|unhandled\s+exception|stack\s*trace|prod(?:uction)?\s+(?:down|broken|issue|error))\b|线上故障|生产故障|生产事故|严重故障|严重报错|线上告警|紧急告警|服务不可用|服务宕机|宕机|崩溃|数据丢失|安全漏洞|权限泄露|紧急回滚|强制回滚|资金损失|资损|阻断性|致命错误/i;

export function isSeriousLarkContext(text: string | undefined): boolean {
  const trimmed = text?.trim();
  if (!trimmed) return false;
  return SERIOUS_CONTEXT_RE.test(trimmed);
}

/** 玩梗/庆祝/情绪化 reaction 集合：严重故障语境下自动抑制，仅放行克制的确认/状态类 reaction（如 OnIt / THUMBSUP / OK / DONE / GLANCE）。 */
export const PLAYFUL_LARK_REACTION_EMOJIS = new Set<string>([
  'party',
  'laugh',
  'lol',
  'chuckle',
  'fireworks',
  'beer',
  'cake',
  'gift',
  'poop',
  'bomb',
  'fingerheart',
  'love',
  'wink',
  'yeah',
  'trophy',
  'music',
  'rose',
  'heart',
  'blush',
  'fire'
]);

export function isPlayfulLarkReactionEmoji(emojiCode: string | undefined): boolean {
  const trimmed = emojiCode?.trim().toLowerCase();
  return Boolean(trimmed && PLAYFUL_LARK_REACTION_EMOJIS.has(trimmed));
}
