import { z } from 'zod';
import type { Locale } from './i18n/index.js';

/** 持久化在 `configs` 表中的群成员交互统计配置键。 */
export const CHAT_MEMBER_STATS_CONFIG_KEY = 'chat_member_stats.config';

export const chatMemberStatEventKinds = ['message', 'turn', 'card_action'] as const;
export type ChatMemberStatEventKind = (typeof chatMemberStatEventKinds)[number];

export const chatMemberSenderTypes = ['user', 'bot', 'unknown'] as const;
export type ChatMemberSenderType = (typeof chatMemberSenderTypes)[number];

export const DEFAULT_CHAT_MEMBER_STATS_RETENTION_DAYS = 90;
export const DEFAULT_CHAT_MEMBER_STATS_DEDUP_RETENTION_DAYS = 30;
export const MAX_CHAT_MEMBER_STATS_RETENTION_DAYS = 3650;
export const MAX_CHAT_MEMBER_STATS_DEDUP_RETENTION_DAYS = 365;

export const chatMemberStatsConfigSchema = z.object({
  /** 是否启用群成员交互统计持久化（关闭后停止写入，不清除存量数据）。 */
  enabled: z.boolean().default(true),
  /** 统计聚合记录的保留天数（按最后交互时间滚动过期清理，默认 90 天）。 */
  retentionDays: z.number().int().min(1).max(MAX_CHAT_MEMBER_STATS_RETENTION_DAYS).default(DEFAULT_CHAT_MEMBER_STATS_RETENTION_DAYS),
  /** 幂等去重台账保留天数（用于防止消息/回调重试重复计数，默认 30 天）。 */
  dedupRetentionDays: z.number().int().min(1).max(MAX_CHAT_MEMBER_STATS_DEDUP_RETENTION_DAYS).default(DEFAULT_CHAT_MEMBER_STATS_DEDUP_RETENTION_DAYS),
  /**
   * 是否记录未唤醒机器人的普通群聊消息（隐私合规边界）：
   * 默认 false —— 仅统计实际与机器人交互的轮次与卡片点击，不被动记录无关群聊发言。
   */
  trackPassiveMessages: z.boolean().default(false),
  /** 是否持久化群成员显示名称（关闭时仅保存脱敏 ID，用于最小化个人信息存储）。 */
  storeDisplayName: z.boolean().default(true),
  /**
   * 高敏上下文按插件显式授权开关（参照 OpenClaw `hooks.allowConversationAccess` 最小权限语义）：
   * 默认 false（本机可信目录中的声明式插件可按白名单声明读取，也可在 `output_plugins.config.contextAccess` 单独拒绝某插件）；
   * 开启 true 后改为默认拒绝（fail-closed），仅对显式授权 `allowMemberStats: true` 的插件开放群成员统计。
   */
  requireExplicitPluginConsent: z.boolean().default(false)
});

export type ChatMemberStatsConfig = z.infer<typeof chatMemberStatsConfigSchema>;
export type ChatMemberStatsConfigPatch = Partial<ChatMemberStatsConfig>;

export const DEFAULT_CHAT_MEMBER_STATS_CONFIG: ChatMemberStatsConfig = {
  enabled: true,
  retentionDays: DEFAULT_CHAT_MEMBER_STATS_RETENTION_DAYS,
  dedupRetentionDays: DEFAULT_CHAT_MEMBER_STATS_DEDUP_RETENTION_DAYS,
  trackPassiveMessages: false,
  storeDisplayName: true,
  requireExplicitPluginConsent: false
};

export function normalizeChatMemberStatsConfig(raw: unknown): ChatMemberStatsConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_CHAT_MEMBER_STATS_CONFIG };
  }
  const parsed = chatMemberStatsConfigSchema.safeParse(raw);
  if (parsed.success) {
    return {
      ...parsed.data,
      dedupRetentionDays: Math.min(parsed.data.dedupRetentionDays, parsed.data.retentionDays)
    };
  }
  const rec = raw as Record<string, unknown>;
  const retentionDays = typeof rec.retentionDays === 'number' && Number.isInteger(rec.retentionDays)
    ? Math.min(MAX_CHAT_MEMBER_STATS_RETENTION_DAYS, Math.max(1, rec.retentionDays))
    : DEFAULT_CHAT_MEMBER_STATS_RETENTION_DAYS;
  const dedupRetentionDays = typeof rec.dedupRetentionDays === 'number' && Number.isInteger(rec.dedupRetentionDays)
    ? Math.min(retentionDays, Math.min(MAX_CHAT_MEMBER_STATS_DEDUP_RETENTION_DAYS, Math.max(1, rec.dedupRetentionDays)))
    : Math.min(retentionDays, DEFAULT_CHAT_MEMBER_STATS_DEDUP_RETENTION_DAYS);
  return {
    enabled: typeof rec.enabled === 'boolean' ? rec.enabled : DEFAULT_CHAT_MEMBER_STATS_CONFIG.enabled,
    retentionDays,
    dedupRetentionDays,
    trackPassiveMessages: typeof rec.trackPassiveMessages === 'boolean'
      ? rec.trackPassiveMessages
      : DEFAULT_CHAT_MEMBER_STATS_CONFIG.trackPassiveMessages,
    storeDisplayName: typeof rec.storeDisplayName === 'boolean'
      ? rec.storeDisplayName
      : DEFAULT_CHAT_MEMBER_STATS_CONFIG.storeDisplayName,
    requireExplicitPluginConsent: typeof rec.requireExplicitPluginConsent === 'boolean'
      ? rec.requireExplicitPluginConsent
      : DEFAULT_CHAT_MEMBER_STATS_CONFIG.requireExplicitPluginConsent
  };
}

export interface ChatMemberStatRecord {
  channel: string;
  chatId: string;
  senderId: string;
  senderName?: string | null;
  senderType: ChatMemberSenderType;
  /** 统计到的入站消息总数（按 message_id 幂等去重）。 */
  messageCount: number;
  /** 与机器人发生的有效交互总次数（唤醒轮次 + 交互卡片操作，不重复累计）。 */
  interactionCount: number;
  /** 交互卡片点击 / 表单提交次数（按操作者身份累计）。 */
  cardActionCount: number;
  /** 产生交互的去重活跃自然日数（UTC YYYY-MM-DD）。 */
  activeDays: number;
  lastActiveDay?: string | null;
  firstInteractionAt: string;
  lastInteractionAt: string;
  createdAt: string;
  updatedAt: string;
}

export type ChatMemberAffinityLevel = 0 | 1 | 2 | 3 | 4 | 5;

export interface ChatMemberAffinityMetrics {
  /** 0~100 整数：按历史交互频次与活跃天数确定性计算，可复现、不依赖模型猜测。 */
  affinityScore: number;
  /** 0~5 档位。 */
  affinityLevel: ChatMemberAffinityLevel;
  /** 本地化好感度 / 活跃度等级文案。 */
  affinityLabel: string;
  /** 10 格字符进度条，例如 `██████░░░░ 60%`。 */
  affinityBar: string;
}

export interface ChatMemberStatSummary extends ChatMemberStatRecord, ChatMemberAffinityMetrics {
  /** 当前群内按交互次数降序的 1-based 排名。 */
  rank: number;
  /** 当前群内纳入统计的成员总数。 */
  chatMemberCount: number;
  /** 当前群内全部成员累计交互总次数。 */
  chatTotalInteractions: number;
  /** 当前成员占该群总交互次数的百分比（0~100，保留 1 位小数）。 */
  sharePercent: number;
}

export interface ChatMemberStatsChatOverview {
  channel: string;
  chatId: string;
  memberCount: number;
  totalInteractions: number;
  totalMessages: number;
  lastInteractionAt: string;
}

export interface RecordChatMemberInteractionInput {
  channel?: string;
  chatId: string;
  senderId: string;
  senderName?: string | null;
  senderType?: ChatMemberSenderType;
  eventKind: ChatMemberStatEventKind;
  /** 唯一幂等事件键（如飞书 `om_*` messageId 或回调幂等键），防止重试与多实例重复累加。 */
  eventId: string;
  occurredAt?: string;
  /** 为 true 且 `eventKind === 'turn'` 时，在单事务内同时幂等登记对应的 `'message'` 事件，不重复计数。 */
  alsoCountMessage?: boolean;
  /** 是否允许持久化显示名；为 false 时不写入 `sender_name`。 */
  storeDisplayName?: boolean;
}

export interface RecordChatMemberInteractionResult {
  recorded: boolean;
  deduplicated: boolean;
  record?: ChatMemberStatRecord;
}

export interface ChatMemberStatsListResult {
  channel: string;
  chatId: string;
  totalMembers: number;
  totalInteractions: number;
  members: ChatMemberStatSummary[];
}

export interface ChatMemberStatsPruneResult {
  deletedStats: number;
  deletedEvents: number;
  statsCutoffAt: string;
  eventsCutoffAt: string;
}

export interface ChatMemberStatsRepository {
  recordInteraction(input: RecordChatMemberInteractionInput): Promise<RecordChatMemberInteractionResult>;
  getMember(
    channel: string,
    chatId: string,
    senderId: string,
    options?: { locale?: Locale }
  ): Promise<ChatMemberStatSummary | undefined>;
  listByChat(
    channel: string,
    chatId: string,
    options?: { limit?: number; senderId?: string; locale?: Locale }
  ): Promise<ChatMemberStatsListResult>;
  listChats(channel?: string, limit?: number): Promise<ChatMemberStatsChatOverview[]>;
  updateSenderName(channel: string, chatId: string, senderId: string, senderName: string): Promise<void>;
  pruneExpired(options: {
    retentionDays: number;
    dedupRetentionDays?: number;
    nowIso?: string;
  }): Promise<ChatMemberStatsPruneResult>;
  clearChat(channel: string, chatId: string): Promise<{ deletedStats: number; deletedEvents: number }>;
  deleteMember(channel: string, senderId: string, chatId?: string): Promise<{ deletedStats: number; deletedEvents: number }>;
}

const AFFINITY_LABELS: Record<Locale, readonly [string, string, string, string, string, string]> = {
  'zh-CN': ['初次见面', '初识', '眼熟', '熟络', '默契', '铁杆搭档'],
  'en-US': ['First Meeting', 'Newcomer', 'Familiar', 'Regular', 'Trusted', 'Close Partner']
};

/**
 * 确定性计算群成员交互「好感度 / 活跃度」指标（纯函数，零随机性，跨重启完全可复现）：
 * - 交互频次分量（最高 70 分）：`70 * (1 - exp(-interactionCount / 12))`
 * - 多日活跃分量（最高 30 分）：`min(30, activeDays * 3)`
 * - 两者相加并钳位到 `[0, 100]` 整数，再映射为 0~5 档位与进度条。
 */
export function computeMemberAffinity(
  input: { interactionCount: number; activeDays: number },
  locale: Locale = 'zh-CN'
): ChatMemberAffinityMetrics {
  const interactions = Math.max(0, Math.floor(Number.isFinite(input.interactionCount) ? input.interactionCount : 0));
  const activeDays = Math.max(0, Math.floor(Number.isFinite(input.activeDays) ? input.activeDays : 0));

  let score = 0;
  if (interactions > 0 || activeDays > 0) {
    const interactionPoints = Math.min(70, Math.round(70 * (1 - Math.exp(-interactions / 12))));
    const dayPoints = Math.min(30, activeDays * 3);
    score = Math.min(100, Math.max(interactions > 0 ? 1 : 0, interactionPoints + dayPoints));
  }

  const level: ChatMemberAffinityLevel = score === 0
    ? 0
    : score < 20
      ? 1
      : score < 40
        ? 2
        : score < 65
          ? 3
          : score < 85
            ? 4
            : 5;

  const labels = AFFINITY_LABELS[locale] ?? AFFINITY_LABELS['zh-CN'];
  const filled = Math.min(10, Math.max(0, Math.round(score / 10)));
  const affinityBar = `${'█'.repeat(filled)}${'░'.repeat(10 - filled)} ${score}%`;

  return {
    affinityScore: score,
    affinityLevel: level,
    affinityLabel: labels[level]!,
    affinityBar
  };
}

export function enrichChatMemberStat(
  record: ChatMemberStatRecord,
  aggregate: { rank: number; chatMemberCount: number; chatTotalInteractions: number },
  locale: Locale = 'zh-CN'
): ChatMemberStatSummary {
  const chatTotalInteractions = Math.max(0, Math.floor(aggregate.chatTotalInteractions));
  const chatMemberCount = Math.max(1, Math.floor(aggregate.chatMemberCount));
  const rank = Math.max(1, Math.floor(aggregate.rank));
  const sharePercent = chatTotalInteractions > 0
    ? Math.round((record.interactionCount / chatTotalInteractions) * 1000) / 10
    : 0;
  return {
    ...record,
    rank,
    chatMemberCount,
    chatTotalInteractions,
    sharePercent,
    ...computeMemberAffinity({
      interactionCount: record.interactionCount,
      activeDays: record.activeDays
    }, locale)
  };
}
