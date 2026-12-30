import type {
  ChatMemberStatsChatOverview,
  ChatMemberStatsConfig,
  ChatMemberStatsListResult
} from '@agent-dock/agent-dock-shared';
import { callDaemon, requireDaemon } from '../session-cli.js';

export interface LarkMemberStatsCliOptions {
  chat?: string;
  sender?: string;
  limit?: string;
  json?: boolean;
  daemonDir?: string;
}

type MemberStatsResponse =
  | (ChatMemberStatsListResult & { retentionDays: number; enabled: boolean; config?: ChatMemberStatsConfig })
  | { channel: string; enabled: boolean; retentionDays: number; chats: ChatMemberStatsChatOverview[]; config?: ChatMemberStatsConfig };

export function formatLarkMemberStatsOutput(data: MemberStatsResponse): string {
  if ('chats' in data) {
    if (!data.chats.length) {
      return `暂无飞书群成员交互统计数据（状态：${data.enabled ? '已启用' : '已暂停'}，留存 ${data.retentionDays} 天）。\n`;
    }
    const lines = [
      `飞书群成员交互统计概览（共 ${data.chats.length} 个会话 · 状态：${data.enabled ? '已启用' : '已暂停'} · 留存 ${data.retentionDays} 天）：`
    ];
    for (const chat of data.chats) {
      lines.push(
        `  - ${chat.chatId}  成员=${chat.memberCount}  交互=${chat.totalInteractions}  消息=${chat.totalMessages}  最近活跃=${chat.lastInteractionAt}`
      );
    }
    return `${lines.join('\n')}\n`;
  }

  if (!data.members.length) {
    return `会话 ${data.chatId} 暂无成员交互统计数据（留存 ${data.retentionDays} 天）。\n`;
  }
  const lines = [
    `会话 ${data.chatId} 成员交互统计（共 ${data.totalMembers} 人，累计交互 ${data.totalInteractions} 次，留存 ${data.retentionDays} 天）：`
  ];
  for (const member of data.members) {
    const label = member.senderName ? `${member.senderName} (${member.senderId})` : member.senderId;
    lines.push(
      `  #${member.rank} ${label}  交互=${member.interactionCount}（消息=${member.messageCount} / 卡片=${member.cardActionCount}）  活跃=${member.activeDays}天  好感度=${member.affinityScore}/100（${member.affinityLabel}）`
    );
  }
  return `${lines.join('\n')}\n`;
}

export async function runLarkMemberStats(options: LarkMemberStatsCliOptions = {}): Promise<string> {
  const daemon = requireDaemon(options.daemonDir);
  const query = new URLSearchParams();
  if (options.chat?.trim()) query.set('chatId', options.chat.trim());
  if (options.sender?.trim()) query.set('senderId', options.sender.trim());
  if (options.limit?.trim()) query.set('limit', options.limit.trim());
  const path = query.size ? `/api/lark/member-stats?${query}` : '/api/lark/member-stats';
  const data = await callDaemon<MemberStatsResponse>(daemon, path, 'GET');
  if (options.json) {
    return `${JSON.stringify(data, null, 2)}\n`;
  }
  return formatLarkMemberStatsOutput(data);
}
