import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import {
  DEFAULT_CHAT_MEMBER_STATS_CONFIG,
  type Session
} from '@agent-dock/agent-dock-shared';
import { ChatMemberStatsService } from './chat-member-stats.js';
import { larkBotsConfigKey } from './lark/config.js';
import {
  LarkAgentToolCapabilityRegistry,
  LarkAgentToolsService,
  larkGroupToolsPrompt,
  type LarkGroupToolClient
} from './lark/agent-tools.js';
import { registerLarkAgentToolRoutes } from './lark/agent-tools-routes.js';
import { runGroupMemberStats } from './lark/agent-tools-cli.js';
import { formatLarkMemberStatsOutput } from './lark/member-stats-cli.js';
import { registerLarkRoutes } from './lark/routes.js';

const openRepos: Array<ReturnType<typeof createRepositories>> = [];
afterEach(() => {
  for (const repo of openRepos.splice(0)) {
    repo.close();
  }
});

const makeGroupSession = (overrides: Partial<Session> = {}): Session => ({
  id: 'ses_group_1',
  agentId: 'codex',
  state: 'idle',
  cwd: '/tmp',
  source: 'lark',
  sourceId: 'cli_bot_a:oc_group_a:group',
  runId: 'run_1',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  ...overrides
});

function fakeClient(): LarkGroupToolClient {
  return {
    getBotInfo: vi.fn(async () => ({ appName: 'Bot A', openId: 'ou_bot_a' })),
    listChatMembers: vi.fn(async () => ({ items: [], hasMore: false, securityLimited: false })),
    listChatMessages: vi.fn(async () => ({ items: [], hasMore: false })),
    getMessage: vi.fn(async messageId => ({
      messageId,
      chatId: 'oc_group_a',
      messageType: 'text',
      createTime: '1000',
      sender: { id: 'ou_alice', type: 'user', name: 'Alice' },
      rawContent: JSON.stringify({ text: 'hi' }),
      mentions: [],
      deleted: false,
      updated: false
    })),
    getMessageItems: vi.fn(async () => []),
    sendText: vi.fn(async input => ({ messageId: 'om_sent', chatId: input.chatId })),
    replyText: vi.fn(async () => ({ messageId: 'om_reply', chatId: 'oc_group_a' })),
    sendPost: vi.fn(async input => ({ messageId: 'om_sent', chatId: input.chatId })),
    replyPost: vi.fn(async () => ({ messageId: 'om_reply', chatId: 'oc_group_a' })),
    uploadImage: vi.fn(async () => 'im_1'),
    sendImage: vi.fn(async input => ({ messageId: 'om_img', chatId: input.chatId })),
    replyImage: vi.fn(async () => ({ messageId: 'om_img_reply', chatId: 'oc_group_a' }))
  };
}

describe('ChatMemberStatsService, HTTP APIs, capability-scoped agent tools & CLI', () => {
  it('enforces privacy toggles (enabled, trackPassiveMessages, storeDisplayName) and config validation', async () => {
    const repos = createRepositories(':memory:');
    openRepos.push(repos);
    const service = new ChatMemberStatsService({
      repo: repos.chatMemberStats,
      config: repos.config
    });

    expect(await service.getConfig()).toEqual(DEFAULT_CHAT_MEMBER_STATS_CONFIG);

    // Default: passive messages are NOT tracked; waking turns ARE tracked.
    const passiveSkipped = await service.recordInboundMessage({
      chatId: 'oc_chat_1',
      messageId: 'om_passive_1',
      senderId: 'ou_alice',
      senderName: 'Alice',
      triggeredTurn: false
    });
    expect(passiveSkipped.recorded).toBe(false);

    const turnRecorded = await service.recordInboundMessage({
      chatId: 'oc_chat_1',
      messageId: 'om_turn_1',
      senderId: 'ou_alice',
      senderName: 'Alice',
      triggeredTurn: true
    });
    expect(turnRecorded.recorded).toBe(true);
    expect(turnRecorded.record).toMatchObject({
      senderName: 'Alice',
      messageCount: 1,
      interactionCount: 1
    });

    // Enable passive tracking + disable display name storage.
    const updated = await service.saveConfig({ trackPassiveMessages: true, storeDisplayName: false, retentionDays: 30 });
    expect(updated).toMatchObject({ trackPassiveMessages: true, storeDisplayName: false, retentionDays: 30 });

    const passiveRecorded = await service.recordInboundMessage({
      chatId: 'oc_chat_1',
      messageId: 'om_passive_2',
      senderId: 'ou_bob',
      senderName: 'Bob Private Name',
      triggeredTurn: false
    });
    expect(passiveRecorded.recorded).toBe(true);
    expect(passiveRecorded.record?.senderName).toBeNull();
    expect(passiveRecorded.record?.messageCount).toBe(1);
    expect(passiveRecorded.record?.interactionCount).toBe(0);

    // Disable stats completely -> neither inbound messages nor card actions are recorded.
    await service.saveConfig({ enabled: false });
    const pausedTurn = await service.recordInboundMessage({
      chatId: 'oc_chat_1',
      messageId: 'om_turn_paused',
      senderId: 'ou_bob',
      triggeredTurn: true
    });
    expect(pausedTurn.recorded).toBe(false);
    const pausedAction = await service.recordCardAction({
      chatId: 'oc_chat_1',
      actionEventId: 'act_paused',
      operatorId: 'ou_bob'
    });
    expect(pausedAction.recorded).toBe(false);

    // Invalid config patch rejected with 400.
    await expect(service.saveConfig({ retentionDays: 0 })).rejects.toMatchObject({
      code: 'INVALID_CHAT_MEMBER_STATS_CONFIG',
      statusCode: 400
    });
  });

  it('scopes agent group member-stats strictly to the session chatId and exposes read-only CLI formatting', async () => {
    const repos = createRepositories(':memory:');
    openRepos.push(repos);
    const session = makeGroupSession();
    await repos.sessions.save(session);
    await repos.config.set(larkBotsConfigKey, JSON.stringify([
      { appId: 'cli_bot_a', appSecret: 'sec_a', name: 'Bot A', defaultAgentId: 'codex', groupToolsEnabled: true, groupToolsAllowSend: true }
    ]));

    const statsService = new ChatMemberStatsService({
      repo: repos.chatMemberStats,
      config: repos.config
    });
    await statsService.recordInboundMessage({
      chatId: 'oc_group_a',
      messageId: 'om_a1',
      senderId: 'ou_alice',
      senderName: 'Alice',
      triggeredTurn: true,
      occurredAt: '2026-12-01T10:00:00.000Z'
    });
    await statsService.recordCardAction({
      chatId: 'oc_group_a',
      actionEventId: 'act_a1',
      operatorId: 'ou_alice',
      operatorName: 'Alice',
      occurredAt: '2026-12-02T10:00:00.000Z'
    });
    // Record sensitive data in ANOTHER chat that this session must NEVER see.
    await statsService.recordInboundMessage({
      chatId: 'oc_secret_other_group',
      messageId: 'om_other_1',
      senderId: 'ou_secret_ceo',
      senderName: 'Secret CEO',
      triggeredTurn: true
    });

    const capabilities = new LarkAgentToolCapabilityRegistry(repos.sessions, 'http://127.0.0.1:4310');
    const token = capabilities.environmentFor(session).agentdock_group_tools_token!;
    const tools = new LarkAgentToolsService(capabilities, repos.config, {
      clientFactory: () => fakeClient(),
      chatMemberStats: statsService
    });

    // Prompt mentions the new member-stats subcommand.
    expect(larkGroupToolsPrompt('/usr/bin/agent-dock')).toContain('group member-stats');

    // Direct service query is bound exclusively to oc_group_a.
    const result = await tools.memberStats(token);
    expect(result.chatId).toBe('oc_group_a');
    expect(result.totalMembers).toBe(1);
    expect(result.members[0]).toMatchObject({
      senderId: 'ou_alice',
      senderName: 'Alice',
      interactionCount: 2,
      cardActionCount: 1,
      activeDays: 2
    });
    expect(JSON.stringify(result)).not.toContain('oc_secret_other_group');
    expect(JSON.stringify(result)).not.toContain('Secret CEO');

    // Querying sender from another chat returns empty list, never leaking cross-chat data.
    const crossChatSender = await tools.memberStats(token, { senderId: 'ou_secret_ceo' });
    expect(crossChatSender.members).toEqual([]);

    // Invalid senderId or limit returns 400.
    await expect(tools.memberStats(token, { senderId: 'bad sender with spaces' })).rejects.toMatchObject({
      code: 'INVALID_GROUP_SENDER_ID',
      statusCode: 400
    });
    await expect(tools.memberStats(token, { limit: 999 })).rejects.toMatchObject({
      statusCode: 400
    });

    // Mount HTTP route and verify agent-tools CLI client `runGroupMemberStats`.
    const app = Fastify();
    registerLarkAgentToolRoutes(app, tools);
    const cliResult = await runGroupMemberStats({ sender: 'ou_alice', limit: '10' }, {
      env: {
        agentdock_group_tools_url: 'http://local/api/lark/agent-tools',
        agentdock_group_tools_token: token
      },
      fetcher: async (url, init) => {
        const parsedUrl = new URL(String(url));
        const res = await app.inject({
          method: (init?.method ?? 'GET') as 'GET' | 'POST',
          url: `${parsedUrl.pathname}${parsedUrl.search}`,
          headers: Object.fromEntries(new Headers(init?.headers).entries())
        });
        return new Response(res.body, {
          status: res.statusCode,
          headers: { 'content-type': 'application/json' }
        });
      }
    });
    expect(cliResult).toMatchObject({
      chatId: 'oc_group_a',
      totalMembers: 1
    });
    await app.close();

    // Human-readable CLI formatter works for both overview and per-chat detail.
    const detailText = formatLarkMemberStatsOutput({
      ...result,
      retentionDays: 90,
      enabled: true
    });
    expect(detailText).toContain('oc_group_a');
    expect(detailText).toContain('Alice (ou_alice)');
    expect(detailText).toContain('好感度=');

    const overviewText = formatLarkMemberStatsOutput({
      channel: 'lark',
      enabled: true,
      retentionDays: 90,
      chats: await statsService.listTrackedChats('lark')
    });
    expect(overviewText).toContain('oc_group_a');
  });

  it('exposes /api/lark/member-stats read, config, prune, and delete endpoints cleanly', async () => {
    const repos = createRepositories(':memory:');
    openRepos.push(repos);
    const statsService = new ChatMemberStatsService({
      repo: repos.chatMemberStats,
      config: repos.config
    });
    await statsService.recordInboundMessage({
      chatId: 'oc_ops_1',
      messageId: 'om_1',
      senderId: 'ou_alice',
      senderName: 'Alice',
      triggeredTurn: true,
      occurredAt: '2026-12-10T08:00:00.000Z'
    });
    await statsService.recordInboundMessage({
      chatId: 'oc_ops_1',
      messageId: 'om_2',
      senderId: 'ou_bob',
      senderName: 'Bob',
      triggeredTurn: true,
      occurredAt: '2026-12-10T09:00:00.000Z'
    });

    const app = Fastify();
    const runtimeStub: any = {
      listAgents: vi.fn(async () => []),
      start: vi.fn(),
      getSession: vi.fn(async () => undefined),
      send: vi.fn(),
      dispatch: vi.fn(),
      interrupt: vi.fn(),
      subscribe: vi.fn(() => () => undefined),
      onSessionLifecycle: vi.fn(() => () => undefined),
      onTurnLifecycle: vi.fn(() => () => undefined)
    };
    registerLarkRoutes(app, {
      runtime: runtimeStub,
      config: repos.config,
      channelMappings: repos.channelMappings,
      chatMemberStats: statsService
    });

    try {
      // Overview without chatId
      const overviewRes = await app.inject({ method: 'GET', url: '/api/lark/member-stats' });
      expect(overviewRes.statusCode).toBe(200);
      expect(overviewRes.json()).toMatchObject({
        channel: 'lark',
        enabled: true,
        chats: [expect.objectContaining({ chatId: 'oc_ops_1', memberCount: 2 })]
      });

      // Specific chatId + senderId filter
      const chatRes = await app.inject({ method: 'GET', url: '/api/lark/member-stats?chatId=oc_ops_1&senderId=ou_alice' });
      expect(chatRes.statusCode).toBe(200);
      expect(chatRes.json()).toMatchObject({
        chatId: 'oc_ops_1',
        totalMembers: 2,
        members: [expect.objectContaining({ senderId: 'ou_alice', senderName: 'Alice' })]
      });

      // Config GET + PUT
      const cfgGet = await app.inject({ method: 'GET', url: '/api/lark/member-stats/config' });
      expect(cfgGet.statusCode).toBe(200);
      expect(cfgGet.json()).toMatchObject({ config: { retentionDays: 90, enabled: true } });

      const cfgPut = await app.inject({
        method: 'PUT',
        url: '/api/lark/member-stats/config',
        payload: { retentionDays: 45, trackPassiveMessages: true }
      });
      expect(cfgPut.statusCode).toBe(200);
      expect(cfgPut.json()).toMatchObject({ config: { retentionDays: 45, trackPassiveMessages: true } });

      // Prune endpoint
      const pruneRes = await app.inject({
        method: 'POST',
        url: '/api/lark/member-stats/prune',
        payload: { retentionDays: 45 }
      });
      expect(pruneRes.statusCode).toBe(200);
      expect(pruneRes.json()).toMatchObject({ deletedStats: 0 });

      // DELETE requires chatId or senderId
      const badDelete = await app.inject({ method: 'DELETE', url: '/api/lark/member-stats' });
      expect(badDelete.statusCode).toBe(400);

      // DELETE single member
      const delMember = await app.inject({ method: 'DELETE', url: '/api/lark/member-stats?chatId=oc_ops_1&senderId=ou_bob' });
      expect(delMember.statusCode).toBe(200);
      expect(delMember.json()).toMatchObject({ deletedStats: 1 });
      expect(await statsService.getMemberStats('lark', 'oc_ops_1', 'ou_bob')).toBeUndefined();
      expect(await statsService.getMemberStats('lark', 'oc_ops_1', 'ou_alice')).toBeDefined();
    } finally {
      await app.close();
    }
  });
});
