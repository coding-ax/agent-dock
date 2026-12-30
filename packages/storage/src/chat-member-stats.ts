import type Database from 'better-sqlite3';
import {
  enrichChatMemberStat,
  type ChatMemberSenderType,
  type ChatMemberStatRecord,
  type ChatMemberStatsChatOverview,
  type ChatMemberStatsRepository,
  type Locale,
  type RecordChatMemberInteractionInput
} from '@agent-dock/agent-dock-shared';

interface ChatMemberStatRow {
  channel: string;
  chat_id: string;
  sender_id: string;
  sender_name: string | null;
  sender_type: string;
  message_count: number;
  interaction_count: number;
  card_action_count: number;
  active_days: number;
  last_active_day: string | null;
  first_interaction_at: string;
  last_interaction_at: string;
  created_at: string;
  updated_at: string;
}

function normalizeIsoTimestamp(raw?: string): string {
  if (raw?.trim()) {
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toISOString();
    }
  }
  return new Date().toISOString();
}

function normalizeSenderType(raw?: string | null): ChatMemberSenderType {
  if (raw === 'user' || raw === 'bot') return raw;
  return 'unknown';
}

function sanitizeDisplayName(
  senderName: string | null | undefined,
  senderId: string,
  storeDisplayName: boolean
): string | null {
  if (!storeDisplayName) return null;
  const trimmed = senderName?.trim();
  if (!trimmed || trimmed === senderId) return null;
  return trimmed.slice(0, 120);
}

function hydrateRow(row: ChatMemberStatRow): ChatMemberStatRecord {
  return {
    channel: row.channel,
    chatId: row.chat_id,
    senderId: row.sender_id,
    senderName: row.sender_name,
    senderType: normalizeSenderType(row.sender_type),
    messageCount: Number(row.message_count ?? 0),
    interactionCount: Number(row.interaction_count ?? 0),
    cardActionCount: Number(row.card_action_count ?? 0),
    activeDays: Number(row.active_days ?? 0),
    lastActiveDay: row.last_active_day,
    firstInteractionAt: row.first_interaction_at,
    lastInteractionAt: row.last_interaction_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

/**
 * 群成员交互统计仓库（SQLite WAL 原子事务 + 唯一键幂等去重 + 跨群严格隔离 + 留存周期清理）：
 * - `chat_member_stats`：按 `(channel, chat_id, sender_id)` 聚合累计统计；
 * - `chat_member_stat_events`：按 `(channel, chat_id, event_kind, event_id)` 幂等去重台账，
 *   多实例部署、WS 重连重放或双机器人同群监听下绝不重复计数。
 */
export function createChatMemberStatsRepository(sqlite: Database.Database): ChatMemberStatsRepository {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS chat_member_stats (
      channel TEXT NOT NULL DEFAULT 'lark',
      chat_id TEXT NOT NULL,
      sender_id TEXT NOT NULL,
      sender_name TEXT,
      sender_type TEXT NOT NULL DEFAULT 'user',
      message_count INTEGER NOT NULL DEFAULT 0,
      interaction_count INTEGER NOT NULL DEFAULT 0,
      card_action_count INTEGER NOT NULL DEFAULT 0,
      active_days INTEGER NOT NULL DEFAULT 0,
      last_active_day TEXT,
      first_interaction_at TEXT NOT NULL,
      last_interaction_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (channel, chat_id, sender_id)
    );
    CREATE INDEX IF NOT EXISTS chat_member_stats_chat_rank
      ON chat_member_stats(channel, chat_id, interaction_count DESC, last_interaction_at DESC, sender_id ASC);
    CREATE INDEX IF NOT EXISTS chat_member_stats_last_interaction
      ON chat_member_stats(last_interaction_at);

    CREATE TABLE IF NOT EXISTS chat_member_stat_events (
      channel TEXT NOT NULL DEFAULT 'lark',
      chat_id TEXT NOT NULL,
      event_kind TEXT NOT NULL,
      event_id TEXT NOT NULL,
      sender_id TEXT NOT NULL,
      occurred_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (channel, chat_id, event_kind, event_id)
    );
    CREATE INDEX IF NOT EXISTS chat_member_stat_events_occurred
      ON chat_member_stat_events(occurred_at);
    CREATE INDEX IF NOT EXISTS chat_member_stat_events_sender
      ON chat_member_stat_events(channel, sender_id, chat_id);
  `);

  const insertEventStmt = sqlite.prepare(`
    INSERT OR IGNORE INTO chat_member_stat_events (
      channel, chat_id, event_kind, event_id, sender_id, occurred_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  const upsertStatStmt = sqlite.prepare(`
    INSERT INTO chat_member_stats (
      channel, chat_id, sender_id, sender_name, sender_type,
      message_count, interaction_count, card_action_count,
      active_days, last_active_day,
      first_interaction_at, last_interaction_at, created_at, updated_at
    ) VALUES (
      @channel, @chat_id, @sender_id, @sender_name, @sender_type,
      @message_delta, @interaction_delta, @card_action_delta,
      @initial_active_days, @active_day,
      @occurred_at, @occurred_at, @now_iso, @now_iso
    )
    ON CONFLICT(channel, chat_id, sender_id) DO UPDATE SET
      sender_name = CASE
        WHEN excluded.sender_name IS NOT NULL AND trim(excluded.sender_name) != '' THEN excluded.sender_name
        ELSE chat_member_stats.sender_name
      END,
      sender_type = CASE
        WHEN chat_member_stats.sender_type = 'unknown' AND excluded.sender_type != 'unknown' THEN excluded.sender_type
        ELSE chat_member_stats.sender_type
      END,
      message_count = chat_member_stats.message_count + excluded.message_count,
      interaction_count = chat_member_stats.interaction_count + excluded.interaction_count,
      card_action_count = chat_member_stats.card_action_count + excluded.card_action_count,
      active_days = CASE
        WHEN excluded.last_active_day IS NOT NULL
          AND (chat_member_stats.last_active_day IS NULL OR excluded.last_active_day > chat_member_stats.last_active_day)
        THEN chat_member_stats.active_days + 1
        ELSE chat_member_stats.active_days
      END,
      last_active_day = CASE
        WHEN excluded.last_active_day IS NOT NULL
          AND (chat_member_stats.last_active_day IS NULL OR excluded.last_active_day > chat_member_stats.last_active_day)
        THEN excluded.last_active_day
        ELSE chat_member_stats.last_active_day
      END,
      first_interaction_at = CASE
        WHEN excluded.first_interaction_at < chat_member_stats.first_interaction_at THEN excluded.first_interaction_at
        ELSE chat_member_stats.first_interaction_at
      END,
      last_interaction_at = CASE
        WHEN excluded.last_interaction_at > chat_member_stats.last_interaction_at THEN excluded.last_interaction_at
        ELSE chat_member_stats.last_interaction_at
      END,
      updated_at = excluded.updated_at
  `);

  const updateNameStmt = sqlite.prepare(`
    UPDATE chat_member_stats
    SET sender_name = ?, updated_at = ?
    WHERE channel = ? AND chat_id = ? AND sender_id = ?
  `);

  const getMemberRowStmt = sqlite.prepare(`
    SELECT * FROM chat_member_stats
    WHERE channel = ? AND chat_id = ? AND sender_id = ?
  `);

  const getChatAggregateStmt = sqlite.prepare(`
    SELECT
      count(*) AS total_members,
      coalesce(sum(interaction_count), 0) AS total_interactions
    FROM chat_member_stats
    WHERE channel = ? AND chat_id = ?
  `);

  const getMemberRankStmt = sqlite.prepare(`
    SELECT count(*) + 1 AS rank
    FROM chat_member_stats
    WHERE channel = ? AND chat_id = ?
      AND (
        interaction_count > ?
        OR (interaction_count = ? AND last_interaction_at > ?)
        OR (interaction_count = ? AND last_interaction_at = ? AND sender_id < ?)
      )
  `);

  const listChatMembersStmt = sqlite.prepare(`
    SELECT * FROM chat_member_stats
    WHERE channel = ? AND chat_id = ?
    ORDER BY interaction_count DESC, last_interaction_at DESC, sender_id ASC
    LIMIT ?
  `);

  const listChatsAllStmt = sqlite.prepare(`
    SELECT
      channel,
      chat_id,
      count(*) AS member_count,
      coalesce(sum(interaction_count), 0) AS total_interactions,
      coalesce(sum(message_count), 0) AS total_messages,
      max(last_interaction_at) AS last_interaction_at
    FROM chat_member_stats
    GROUP BY channel, chat_id
    ORDER BY last_interaction_at DESC, chat_id ASC
    LIMIT ?
  `);

  const listChatsByChannelStmt = sqlite.prepare(`
    SELECT
      channel,
      chat_id,
      count(*) AS member_count,
      coalesce(sum(interaction_count), 0) AS total_interactions,
      coalesce(sum(message_count), 0) AS total_messages,
      max(last_interaction_at) AS last_interaction_at
    FROM chat_member_stats
    WHERE channel = ?
    GROUP BY channel, chat_id
    ORDER BY last_interaction_at DESC, chat_id ASC
    LIMIT ?
  `);

  const recordTx = sqlite.transaction((input: RecordChatMemberInteractionInput) => {
    const channel = (input.channel ?? 'lark').trim() || 'lark';
    const chatId = input.chatId.trim();
    const senderId = input.senderId.trim();
    const eventId = input.eventId.trim();
    if (!chatId || !senderId || !eventId) {
      return { recorded: false, deduplicated: false };
    }

    const occurredAt = normalizeIsoTimestamp(input.occurredAt);
    const nowIso = new Date().toISOString();
    const activeDay = occurredAt.slice(0, 10);
    const storeDisplayName = input.storeDisplayName !== false;
    const senderName = sanitizeDisplayName(input.senderName, senderId, storeDisplayName);
    const senderType = normalizeSenderType(input.senderType ?? 'user');

    let messageDelta = 0;
    let interactionDelta = 0;
    let cardActionDelta = 0;

    if (input.eventKind === 'message') {
      const inserted = insertEventStmt.run(channel, chatId, 'message', eventId, senderId, occurredAt, nowIso).changes === 1;
      if (inserted) messageDelta = 1;
    } else if (input.eventKind === 'turn') {
      if (input.alsoCountMessage) {
        const msgInserted = insertEventStmt.run(channel, chatId, 'message', eventId, senderId, occurredAt, nowIso).changes === 1;
        if (msgInserted) messageDelta = 1;
      }
      const turnInserted = insertEventStmt.run(channel, chatId, 'turn', eventId, senderId, occurredAt, nowIso).changes === 1;
      if (turnInserted) interactionDelta = 1;
    } else if (input.eventKind === 'card_action') {
      const cardInserted = insertEventStmt.run(channel, chatId, 'card_action', eventId, senderId, occurredAt, nowIso).changes === 1;
      if (cardInserted) {
        interactionDelta = 1;
        cardActionDelta = 1;
      }
    }

    const anyDelta = messageDelta > 0 || interactionDelta > 0 || cardActionDelta > 0;
    if (!anyDelta) {
      const existing = getMemberRowStmt.get(channel, chatId, senderId) as ChatMemberStatRow | undefined;
      if (existing && senderName && existing.sender_name !== senderName) {
        updateNameStmt.run(senderName, nowIso, channel, chatId, senderId);
        const refreshed = getMemberRowStmt.get(channel, chatId, senderId) as ChatMemberStatRow | undefined;
        return {
          recorded: false,
          deduplicated: true,
          ...(refreshed ? { record: hydrateRow(refreshed) } : {})
        };
      }
      return {
        recorded: false,
        deduplicated: true,
        ...(existing ? { record: hydrateRow(existing) } : {})
      };
    }

    upsertStatStmt.run({
      channel,
      chat_id: chatId,
      sender_id: senderId,
      sender_name: senderName,
      sender_type: senderType,
      message_delta: messageDelta,
      interaction_delta: interactionDelta,
      card_action_delta: cardActionDelta,
      initial_active_days: 1,
      active_day: activeDay,
      occurred_at: occurredAt,
      now_iso: nowIso
    });

    const updated = getMemberRowStmt.get(channel, chatId, senderId) as ChatMemberStatRow | undefined;
    return {
      recorded: true,
      deduplicated: false,
      ...(updated ? { record: hydrateRow(updated) } : {})
    };
  });

  const pruneTx = sqlite.transaction((statsCutoffAt: string, eventsCutoffAt: string) => {
    const deletedStats = sqlite
      .prepare('DELETE FROM chat_member_stats WHERE last_interaction_at < ?')
      .run(statsCutoffAt).changes;
    const deletedEvents = sqlite
      .prepare('DELETE FROM chat_member_stat_events WHERE occurred_at < ?')
      .run(eventsCutoffAt).changes;
    return { deletedStats, deletedEvents, statsCutoffAt, eventsCutoffAt };
  });

  const clearChatTx = sqlite.transaction((channel: string, chatId: string) => {
    const deletedStats = sqlite
      .prepare('DELETE FROM chat_member_stats WHERE channel = ? AND chat_id = ?')
      .run(channel, chatId).changes;
    const deletedEvents = sqlite
      .prepare('DELETE FROM chat_member_stat_events WHERE channel = ? AND chat_id = ?')
      .run(channel, chatId).changes;
    return { deletedStats, deletedEvents };
  });

  const deleteMemberTx = sqlite.transaction((channel: string, senderId: string, chatId?: string) => {
    if (chatId) {
      const deletedStats = sqlite
        .prepare('DELETE FROM chat_member_stats WHERE channel = ? AND chat_id = ? AND sender_id = ?')
        .run(channel, chatId, senderId).changes;
      const deletedEvents = sqlite
        .prepare('DELETE FROM chat_member_stat_events WHERE channel = ? AND chat_id = ? AND sender_id = ?')
        .run(channel, chatId, senderId).changes;
      return { deletedStats, deletedEvents };
    }
    const deletedStats = sqlite
      .prepare('DELETE FROM chat_member_stats WHERE channel = ? AND sender_id = ?')
      .run(channel, senderId).changes;
    const deletedEvents = sqlite
      .prepare('DELETE FROM chat_member_stat_events WHERE channel = ? AND sender_id = ?')
      .run(channel, senderId).changes;
    return { deletedStats, deletedEvents };
  });

  const enrichRow = (
    row: ChatMemberStatRow,
    aggregate: { total_members: number; total_interactions: number },
    rank: number,
    locale: Locale = 'zh-CN'
  ) => enrichChatMemberStat(hydrateRow(row), {
    rank,
    chatMemberCount: Number(aggregate.total_members ?? 1),
    chatTotalInteractions: Number(aggregate.total_interactions ?? 0)
  }, locale);

  return {
    async recordInteraction(input) {
      return recordTx.immediate(input);
    },

    async getMember(channel, chatId, senderId, options = {}) {
      const ch = channel.trim() || 'lark';
      const cid = chatId.trim();
      const sid = senderId.trim();
      if (!cid || !sid) return undefined;
      const row = getMemberRowStmt.get(ch, cid, sid) as ChatMemberStatRow | undefined;
      if (!row) return undefined;
      const aggregate = getChatAggregateStmt.get(ch, cid) as { total_members: number; total_interactions: number };
      const rankRow = getMemberRankStmt.get(
        ch,
        cid,
        row.interaction_count,
        row.interaction_count,
        row.last_interaction_at,
        row.interaction_count,
        row.last_interaction_at,
        row.sender_id
      ) as { rank: number };
      return enrichRow(row, aggregate, Number(rankRow?.rank ?? 1), options.locale);
    },

    async listByChat(channel, chatId, options = {}) {
      const ch = channel.trim() || 'lark';
      const cid = chatId.trim();
      const locale = options.locale ?? 'zh-CN';
      if (!cid) {
        return { channel: ch, chatId: cid, totalMembers: 0, totalInteractions: 0, members: [] };
      }
      const aggregate = getChatAggregateStmt.get(ch, cid) as { total_members: number; total_interactions: number };
      const totalMembers = Number(aggregate?.total_members ?? 0);
      const totalInteractions = Number(aggregate?.total_interactions ?? 0);

      if (options.senderId?.trim()) {
        const sid = options.senderId.trim();
        const row = getMemberRowStmt.get(ch, cid, sid) as ChatMemberStatRow | undefined;
        if (!row) {
          return { channel: ch, chatId: cid, totalMembers, totalInteractions, members: [] };
        }
        const rankRow = getMemberRankStmt.get(
          ch,
          cid,
          row.interaction_count,
          row.interaction_count,
          row.last_interaction_at,
          row.interaction_count,
          row.last_interaction_at,
          row.sender_id
        ) as { rank: number };
        return {
          channel: ch,
          chatId: cid,
          totalMembers,
          totalInteractions,
          members: [enrichRow(row, aggregate, Number(rankRow?.rank ?? 1), locale)]
        };
      }

      const limit = Math.min(200, Math.max(1, Math.floor(options.limit ?? 50)));
      const rows = listChatMembersStmt.all(ch, cid, limit) as ChatMemberStatRow[];
      return {
        channel: ch,
        chatId: cid,
        totalMembers,
        totalInteractions,
        members: rows.map((row, index) => enrichRow(row, aggregate, index + 1, locale))
      };
    },

    async listChats(channel, limit = 100): Promise<ChatMemberStatsChatOverview[]> {
      const bounded = Math.min(200, Math.max(1, Math.floor(limit)));
      const rows = (channel?.trim()
        ? listChatsByChannelStmt.all(channel.trim(), bounded)
        : listChatsAllStmt.all(bounded)) as Array<{
        channel: string;
        chat_id: string;
        member_count: number;
        total_interactions: number;
        total_messages: number;
        last_interaction_at: string;
      }>;
      return rows.map(row => ({
        channel: row.channel,
        chatId: row.chat_id,
        memberCount: Number(row.member_count ?? 0),
        totalInteractions: Number(row.total_interactions ?? 0),
        totalMessages: Number(row.total_messages ?? 0),
        lastInteractionAt: row.last_interaction_at
      }));
    },

    async updateSenderName(channel, chatId, senderId, senderName) {
      const ch = channel.trim() || 'lark';
      const cid = chatId.trim();
      const sid = senderId.trim();
      const cleanName = sanitizeDisplayName(senderName, sid, true);
      if (!cid || !sid || !cleanName) return;
      updateNameStmt.run(cleanName, new Date().toISOString(), ch, cid, sid);
    },

    async pruneExpired(options) {
      const nowMs = options.nowIso ? Date.parse(options.nowIso) : Date.now();
      const baseMs = Number.isFinite(nowMs) ? nowMs : Date.now();
      const retentionDays = Math.max(1, Math.floor(options.retentionDays));
      const dedupRetentionDays = Math.max(1, Math.min(retentionDays, Math.floor(options.dedupRetentionDays ?? Math.min(retentionDays, 30))));
      const statsCutoffAt = new Date(baseMs - retentionDays * 86_400_000).toISOString();
      const eventsCutoffAt = new Date(baseMs - dedupRetentionDays * 86_400_000).toISOString();
      return pruneTx.immediate(statsCutoffAt, eventsCutoffAt);
    },

    async clearChat(channel, chatId) {
      const ch = channel.trim() || 'lark';
      const cid = chatId.trim();
      if (!cid) return { deletedStats: 0, deletedEvents: 0 };
      return clearChatTx.immediate(ch, cid);
    },

    async deleteMember(channel, senderId, chatId) {
      const ch = channel.trim() || 'lark';
      const sid = senderId.trim();
      const cid = chatId?.trim() || undefined;
      if (!sid) return { deletedStats: 0, deletedEvents: 0 };
      return deleteMemberTx.immediate(ch, sid, cid);
    }
  };
}
