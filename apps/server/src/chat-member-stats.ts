import {
  CHAT_MEMBER_STATS_CONFIG_KEY,
  chatMemberStatsConfigSchema,
  DEFAULT_CHAT_MEMBER_STATS_CONFIG,
  normalizeChatMemberStatsConfig,
  RuntimeError,
  type ChatMemberSenderType,
  type ChatMemberStatsChatOverview,
  type ChatMemberStatsConfig,
  type ChatMemberStatsConfigPatch,
  type ChatMemberStatsListResult,
  type ChatMemberStatsPruneResult,
  type ChatMemberStatsRepository,
  type ChatMemberStatSummary,
  type ConfigRepository,
  type Locale,
  type RecordChatMemberInteractionResult
} from '@agent-dock/agent-dock-shared';
import { getActiveServerLocale } from './locale-service.js';

export interface ChatMemberStatsServiceOptions {
  repo: ChatMemberStatsRepository;
  config?: ConfigRepository;
  /** 自动过期清理最小间隔（毫秒），默认 6 小时。 */
  pruneIntervalMs?: number;
  nowMs?: () => number;
}

const DEFAULT_PRUNE_INTERVAL_MS = 6 * 60 * 60_000;

export async function readChatMemberStatsConfig(config?: ConfigRepository): Promise<ChatMemberStatsConfig> {
  if (!config) return { ...DEFAULT_CHAT_MEMBER_STATS_CONFIG };
  const raw = await config.get(CHAT_MEMBER_STATS_CONFIG_KEY).catch(() => undefined);
  if (!raw?.trim()) return { ...DEFAULT_CHAT_MEMBER_STATS_CONFIG };
  try {
    return normalizeChatMemberStatsConfig(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_CHAT_MEMBER_STATS_CONFIG };
  }
}

/**
 * 群成员交互统计应用服务：
 * - 统一管理隐私与留存策略（`enabled` / `retentionDays` / `dedupRetentionDays` / `trackPassiveMessages` / `storeDisplayName`）；
 * - 接收来自可信服务端入站链路的消息与卡片操作事件（拒绝客户端或模型伪造）；
 * - 按需自动触发幂等留存期清理，避免统计表与去重台账无限膨胀。
 */
export class ChatMemberStatsService {
  private readonly pruneIntervalMs: number;
  private readonly nowMs: () => number;
  private lastPrunedAtMs = 0;

  constructor(private readonly options: ChatMemberStatsServiceOptions) {
    this.pruneIntervalMs = Math.max(1_000, options.pruneIntervalMs ?? DEFAULT_PRUNE_INTERVAL_MS);
    this.nowMs = options.nowMs ?? Date.now;
  }

  async getConfig(): Promise<ChatMemberStatsConfig> {
    return readChatMemberStatsConfig(this.options.config);
  }

  async saveConfig(patch: unknown): Promise<ChatMemberStatsConfig> {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new RuntimeError('INVALID_CHAT_MEMBER_STATS_CONFIG', '群成员统计配置必须为 JSON 对象', 400);
    }
    const current = await this.getConfig();
    const candidate: ChatMemberStatsConfigPatch = { ...current, ...(patch as Record<string, unknown>) };
    const parsed = chatMemberStatsConfigSchema.safeParse(candidate);
    if (!parsed.success) {
      const detail = parsed.error.issues.map(issue => `${issue.path.join('.') || 'config'} ${issue.message}`).join('；');
      throw new RuntimeError('INVALID_CHAT_MEMBER_STATS_CONFIG', `群成员统计配置不合法：${detail}`, 400);
    }
    const normalized = normalizeChatMemberStatsConfig(parsed.data);
    if (this.options.config) {
      await this.options.config.set(CHAT_MEMBER_STATS_CONFIG_KEY, JSON.stringify(normalized));
    }
    return normalized;
  }

  private async maybePrune(cfg: ChatMemberStatsConfig): Promise<void> {
    const now = this.nowMs();
    if (this.lastPrunedAtMs > 0 && now - this.lastPrunedAtMs < this.pruneIntervalMs) return;
    this.lastPrunedAtMs = now;
    await this.options.repo.pruneExpired({
      retentionDays: cfg.retentionDays,
      dedupRetentionDays: cfg.dedupRetentionDays,
      nowIso: new Date(now).toISOString()
    }).catch(() => undefined);
  }

  /** 记录服务端可信的入站消息交互（默认仅统计实际唤醒机器人的交互；可选开启 `trackPassiveMessages`）。 */
  async recordInboundMessage(input: {
    channel?: string;
    chatId: string;
    messageId: string;
    senderId: string;
    senderName?: string | null;
    senderType?: ChatMemberSenderType;
    triggeredTurn: boolean;
    occurredAt?: string;
  }): Promise<RecordChatMemberInteractionResult> {
    const chatId = input.chatId?.trim();
    const senderId = input.senderId?.trim();
    const messageId = input.messageId?.trim();
    if (!chatId || !senderId || !messageId) {
      return { recorded: false, deduplicated: false };
    }
    const cfg = await this.getConfig();
    if (!cfg.enabled) {
      return { recorded: false, deduplicated: false };
    }
    if (!input.triggeredTurn && !cfg.trackPassiveMessages) {
      return { recorded: false, deduplicated: false };
    }

    const result = await this.options.repo.recordInteraction({
      channel: input.channel ?? 'lark',
      chatId,
      senderId,
      senderName: cfg.storeDisplayName ? input.senderName : null,
      senderType: input.senderType ?? 'user',
      eventKind: input.triggeredTurn ? 'turn' : 'message',
      eventId: messageId,
      alsoCountMessage: input.triggeredTurn,
      storeDisplayName: cfg.storeDisplayName,
      ...(input.occurredAt ? { occurredAt: input.occurredAt } : {})
    });
    void this.maybePrune(cfg);
    return result;
  }

  /** 记录服务端可信的交互卡片按钮/表单提交（严格按操作者身份累计，与原提问者解耦）。 */
  async recordCardAction(input: {
    channel?: string;
    chatId: string;
    actionEventId: string;
    operatorId: string;
    operatorName?: string | null;
    occurredAt?: string;
  }): Promise<RecordChatMemberInteractionResult> {
    const chatId = input.chatId?.trim();
    const operatorId = input.operatorId?.trim();
    const actionEventId = input.actionEventId?.trim();
    if (!chatId || !operatorId || !actionEventId) {
      return { recorded: false, deduplicated: false };
    }
    const cfg = await this.getConfig();
    if (!cfg.enabled) {
      return { recorded: false, deduplicated: false };
    }
    const result = await this.options.repo.recordInteraction({
      channel: input.channel ?? 'lark',
      chatId,
      senderId: operatorId,
      senderName: cfg.storeDisplayName ? input.operatorName : null,
      senderType: 'user',
      eventKind: 'card_action',
      eventId: actionEventId,
      storeDisplayName: cfg.storeDisplayName,
      ...(input.occurredAt ? { occurredAt: input.occurredAt } : {})
    });
    void this.maybePrune(cfg);
    return result;
  }

  async getMemberStats(
    channel: string,
    chatId: string,
    senderId: string,
    locale: Locale = getActiveServerLocale()
  ): Promise<ChatMemberStatSummary | undefined> {
    return this.options.repo.getMember(channel, chatId, senderId, { locale });
  }

  async listChatMemberStats(
    channel: string,
    chatId: string,
    options: { limit?: number; senderId?: string; locale?: Locale } = {}
  ): Promise<ChatMemberStatsListResult & { retentionDays: number; enabled: boolean }> {
    const cfg = await this.getConfig();
    const locale = options.locale ?? getActiveServerLocale();
    const list = await this.options.repo.listByChat(channel, chatId, {
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
      ...(options.senderId ? { senderId: options.senderId } : {}),
      locale
    });
    return {
      ...list,
      retentionDays: cfg.retentionDays,
      enabled: cfg.enabled
    };
  }

  async listTrackedChats(channel?: string, limit?: number): Promise<ChatMemberStatsChatOverview[]> {
    return this.options.repo.listChats(channel, limit);
  }

  async updateSenderName(channel: string, chatId: string, senderId: string, senderName: string): Promise<void> {
    const cfg = await this.getConfig();
    if (!cfg.enabled || !cfg.storeDisplayName) return;
    await this.options.repo.updateSenderName(channel, chatId, senderId, senderName);
  }

  async pruneNow(override?: { retentionDays?: number; dedupRetentionDays?: number; nowIso?: string }): Promise<ChatMemberStatsPruneResult> {
    const cfg = await this.getConfig();
    const retentionDays = override?.retentionDays ?? cfg.retentionDays;
    const dedupRetentionDays = override?.dedupRetentionDays ?? cfg.dedupRetentionDays;
    this.lastPrunedAtMs = this.nowMs();
    return this.options.repo.pruneExpired({
      retentionDays,
      dedupRetentionDays,
      ...(override?.nowIso ? { nowIso: override.nowIso } : {})
    });
  }

  async clearChat(channel: string, chatId: string): Promise<{ deletedStats: number; deletedEvents: number }> {
    return this.options.repo.clearChat(channel, chatId);
  }

  async deleteMember(channel: string, senderId: string, chatId?: string): Promise<{ deletedStats: number; deletedEvents: number }> {
    return this.options.repo.deleteMember(channel, senderId, chatId);
  }
}
