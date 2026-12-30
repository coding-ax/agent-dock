import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import {
  BUILTIN_CONFIRM_ACTION_PLUGIN_ID,
  CONFIRM_ACTION_INTERACTION_ORIGIN,
  confirmActionOutputPlugin,
  createDeclarativeOutputPlugin,
  declarativePluginInteractionOrigin,
  outputPluginInstanceKey,
  parseConfirmActionInteraction,
  parseDeclarativeInteraction,
  type AgentEvent,
  type ChannelMapping,
  type ChannelMappingRepository,
  type ConfigRepository,
  type DeclarativeOutputPluginManifest,
  type Session
} from '@agent-dock/agent-dock-shared';
import { ChatMemberStatsService } from '../../chat-member-stats.js';
import { OutputPluginService } from '../../output-plugins/service.js';
import { defaultHighRiskPattern, saveLarkConfig, type StoredLarkConfig } from '../config.js';
import { LarkMessageCoordinator, renderLarkCardElements, toLarkCardCallbackResponse, type LarkRuntime } from '../listener.js';
import type { LarkCardService } from '../service.js';
import { LarkTurnSyncService } from '../turn-sync.js';
import { LarkTurnTracker } from '../turn-tracker.js';
import {
  createDefaultLarkOutputPluginAdapterRegistry,
  LARK_CONFIRM_ACTION_COMMENT,
  LARK_CONFIRM_ACTION_DECIDE,
  LARK_OUTPUT_PLUGIN_ACTION_CLICK,
  LARK_OUTPUT_PLUGIN_ACTION_FORM,
  LARK_OUTPUT_PLUGIN_CARD_CHANNEL
} from './index.js';

function createMemoryConfig(): ConfigRepository {
  const store = new Map<string, string>();
  return {
    get: async key => store.get(key),
    set: async (key, value) => { store.set(key, value); }
  };
}

function createMemoryMappings(): ChannelMappingRepository {
  const store = new Map<string, ChannelMapping>();
  return {
    get: async (channel, externalId) => store.get(`${channel}:${externalId}`),
    list: async channel => [...store.values()].filter(row => row.channel === channel),
    save: async mapping => { store.set(`${mapping.channel}:${mapping.externalId}`, mapping); }
  };
}

const baseBotConfig: StoredLarkConfig = {
  appId: 'cli_test_bot',
  appSecret: 'secret_placeholder',
  name: '测试机器人',
  defaultAgentId: 'codex',
  listening: true,
  groupToolsEnabled: false,
  groupToolsAllowSend: false,
  groupSessionScope: 'user',
  pushIntervalMs: 500,
  hideTraceOnComplete: false,
  quietReply: false,
  allowedUsers: [],
  allowedEmails: [],
  allowedBots: [],
  peerBotsAllowed: true,
  highRiskAllowedUsers: [],
  highRiskAllowedEmails: [],
  highRiskPattern: defaultHighRiskPattern,
  gateEnabled: false,
  softGateEnabled: false,
  hardGateEnabled: false,
  hookTrustConfirmed: false,
  preInjectPrompt: '',
  webBaseUrl: 'http://127.0.0.1:4310'
};

const approvalManifest: DeclarativeOutputPluginManifest = {
  id: 'local:deploy-approval',
  name: '发布审批卡',
  description: '生产发布审批',
  icon: 'shield-check',
  tagName: 'agentdock-deploy-approval',
  version: '1.0.0',
  defaultEnabled: true,
  kind: 'action-card',
  card: {
    accentTone: 'amber',
    headerTitle: '生产发布审批',
    allowNote: true,
    actions: [
      { value: 'approve', label: '确认发布', style: 'primary' },
      { value: 'reject', label: '驳回', style: 'danger' }
    ]
  }
};

const envFormManifest: DeclarativeOutputPluginManifest = {
  id: 'local:env-form',
  name: '参数收集卡',
  description: '填写部署参数',
  icon: 'clipboard-list',
  tagName: 'agentdock-env-form',
  version: '1.0.0',
  defaultEnabled: true,
  kind: 'form-card',
  card: {
    accentTone: 'sky',
    submitLabel: '确认提交',
    allowNote: false
  }
};

describe('Lark Output Plugins Adapter Registry & Coordinator integration', () => {
  it('builds Schema 2.0 action-card & form-card and parses callbacks cleanly', () => {
    const adapters = createDefaultLarkOutputPluginAdapterRegistry();
    const approvalPlugin = createDeclarativeOutputPlugin(approvalManifest);
    const formPlugin = createDeclarativeOutputPlugin(envFormManifest);

    const approvalParsed = approvalPlugin.parseOutput(`请确认发布：
<agentdock-deploy-approval id="rel_9" title="发布 v0.4.0">
  <summary>生产集群升级</summary>
  <field label="集群">prod-cn</field>
</agentdock-deploy-approval>`);
    expect(approvalParsed).not.toBeNull();

    const approvalAdapter = adapters.resolve(approvalPlugin)!;
    const card = approvalAdapter.buildCard({
      cardId: 'outpc_1',
      plugin: approvalPlugin,
      spec: approvalParsed!.spec,
      sessionId: 'ses_1',
      webBaseUrl: 'http://127.0.0.1:4310'
    }) as any;
    expect(card.schema).toBe('2.0');
    expect(card.header.template).toBe('orange');
    expect(card.body.elements.some((el: any) => el.tag === 'button' && el.behaviors?.[0]?.value?.action === LARK_OUTPUT_PLUGIN_ACTION_CLICK)).toBe(true);

    const parsedClick = approvalAdapter.parseAction!(
      approvalParsed!.spec,
      LARK_OUTPUT_PLUGIN_ACTION_CLICK,
      { action_value: 'approve' }
    );
    expect(parsedClick).toEqual({
      ok: true,
      interaction: { actionValue: 'approve', actionLabel: '确认发布' }
    });

    // Form card
    const formParsed = formPlugin.parseOutput(`<agentdock-env-form id="f_9" title="配置参数">
  <field name="region" label="区域" type="select" required="true" options="cn:中国,us:美国"/>
  <field name="tag" label="镜像标签" type="text" required="true"/>
</agentdock-env-form>`);
    const formAdapter = adapters.resolve(formPlugin)!;
    const formCard = formAdapter.buildCard({
      cardId: 'outpc_2',
      plugin: formPlugin,
      spec: formParsed!.spec
    }) as any;
    expect(formCard.schema).toBe('2.0');
    expect(formCard.body.elements.some((el: any) => el.tag === 'form')).toBe(true);

    const missingRequired = formAdapter.parseAction!(
      formParsed!.spec,
      LARK_OUTPUT_PLUGIN_ACTION_FORM,
      {},
      { f_0: 'cn', f_1: '' }
    );
    expect(missingRequired.ok).toBe(false);

    const validForm = formAdapter.parseAction!(
      formParsed!.spec,
      LARK_OUTPUT_PLUGIN_ACTION_FORM,
      {},
      { f_0: 'cn', f_1: 'v0.4.0' }
    );
    expect(validForm).toEqual({
      ok: true,
      interaction: {
        actionValue: 'submit',
        actionLabel: '确认提交',
        fields: [
          { name: 'region', label: '区域', value: 'cn', displayValue: '中国' },
          { name: 'tag', label: '镜像标签', value: 'v0.4.0' }
        ]
      }
    });
  });

  it('strips trailing XML in renderLarkCardElements, pushes declarative card, handles callback idempotently, and locks card', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentdock-lark-outp-'));
    try {
      writeFileSync(join(dir, 'deploy-approval.json'), JSON.stringify(approvalManifest, null, 2));
      const configRepo = createMemoryConfig();
      await saveLarkConfig(configRepo, undefined, baseBotConfig);
      const mappings = createMemoryMappings();
      const dispatched: Array<{ prompt: string; agentPrompt?: string; origin?: string }> = [];
      const session: Session = {
        id: 'ses_lark_1',
        agentId: 'codex',
        state: 'completed',
        cwd: '/tmp',
        runId: 'run_1',
        createdAt: '2026-11-27T00:00:00.000Z',
        updatedAt: '2026-11-27T00:00:00.000Z'
      };

      const runtime: LarkRuntime = {
        listAgents: vi.fn(async () => []),
        start: vi.fn(async () => session),
        getSession: vi.fn(async () => session),
        send: vi.fn(async () => ({ id: 't1', sessionId: session.id, prompt: '', status: 'completed', createdAt: '', updatedAt: '' })),
        dispatch: vi.fn(async (_id, prompt, _mode, agentPrompt, _risk, origin) => {
          dispatched.push({ prompt, agentPrompt, origin });
          return { id: `task_${dispatched.length}`, sessionId: session.id, prompt, status: 'queued', origin: origin ?? null, createdAt: '', updatedAt: '' };
        }),
        interrupt: vi.fn(async () => undefined),
        subscribe: vi.fn(() => () => undefined)
      };

      const sentCards: Array<Record<string, unknown>> = [];
      const updatedCards: Array<{ messageId: string; card: Record<string, unknown> }> = [];
      const service = {
        send: vi.fn(async () => ({ messageId: 'om_trace_1' })),
        update: vi.fn(async () => ({ messageId: 'om_trace_1' })),
        sendInteractiveCard: vi.fn(async (input: any) => {
          sentCards.push(input.card);
          return { messageId: `om_plugin_${sentCards.length}` };
        }),
        replyInteractiveCard: vi.fn(async (input: any) => {
          sentCards.push(input.card);
          return { messageId: `om_plugin_${sentCards.length}` };
        }),
        updateInteractiveCard: vi.fn(async (input: any) => {
          updatedCards.push({ messageId: input.messageId, card: input.card });
          return { messageId: input.messageId };
        }),
        getUserName: vi.fn(async () => '暮雪离歌'),
        getChat: vi.fn(async () => ({ chatId: 'oc_ops', name: '运维群', userCount: 3 })),
        listChats: vi.fn(async () => ({ items: [], hasMore: false })),
        reply: vi.fn(async () => ({ messageId: 'om_trace_reply_1', chatId: 'oc_ops' }))
      } as unknown as LarkCardService;

      const outputPlugins = new OutputPluginService({
        config: configRepo,
        channelMappings: mappings,
        runtime: runtime as any,
        localPluginsDir: dir
      });

      const events: AgentEvent[] = [{
        id: 'e1',
        sessionId: session.id,
        sequence: 1,
        type: 'text',
        timestamp: '2026-11-27T00:00:01.000Z',
        data: {
          role: 'assistant',
          text: `检查完毕，等待审批。\n\n<agentdock-deploy-approval id="rel_88" title="生产发布"><summary>准备升级</summary></agentdock-deploy-approval>`
        }
      }];

      // renderLarkCardElements 隐藏裸 XML 并展示引导文案
      const rendered = renderLarkCardElements(events, { traceLimit: 50 }, true, false, {
        outputPluginRegistry: outputPlugins.registry,
        enabledOutputPluginIds: new Set(['local:deploy-approval'])
      });
      const finalMd = rendered.find(el => el.element_id === 'final_output')?.content ?? '';
      expect(finalMd).toContain('检查完毕，等待审批。');
      expect(finalMd).not.toContain('<agentdock-deploy-approval');

      const coordinator = new LarkMessageCoordinator(
        runtime,
        service,
        { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        () => 0,
        'ou_bot',
        undefined,
        mappings,
        configRepo,
        undefined,
        outputPlugins,
        undefined,
        undefined,
        15
      );

      const extracted = outputPlugins.registry.parseTrailingOutput(events[0]!.data.text as string);
      const pushed = await coordinator.pushOutputPluginCard({
        config: baseBotConfig,
        sessionId: session.id,
        chatId: 'oc_ops',
        chatType: 'group',
        pluginId: extracted!.pluginId,
        spec: extracted!.spec
      });
      expect(pushed).toBeDefined();
      expect(await mappings.get(LARK_OUTPUT_PLUGIN_CARD_CHANNEL, pushed!.cardId)).toBeDefined();

      // 首次飞书点击回调 -> 派发续跑轮次 + 同步返回绿色锁定卡 + 回调后异步 PATCH 兜底
      const firstToast = await coordinator.handleAction(
        {
          action: LARK_OUTPUT_PLUGIN_ACTION_CLICK,
          plugin_id: 'local:deploy-approval',
          card_id: pushed!.cardId,
          action_value: 'approve'
        },
        'ou_operator_1'
      );
      expect(firstToast).toMatchObject({
        type: 'success',
        content: expect.any(String),
        card: expect.objectContaining({
          schema: '2.0',
          config: expect.objectContaining({ update_multi: true }),
          header: expect.objectContaining({ template: 'green' })
        })
      });
      const firstCb = toLarkCardCallbackResponse(firstToast);
      expect(firstCb?.card?.type).toBe('raw');
      expect((firstCb?.card?.data as any)?.header?.template).toBe('green');
      expect(dispatched).toHaveLength(1);
      expect(dispatched[0]!.origin).toBe(declarativePluginInteractionOrigin('local:deploy-approval'));
      expect(parseDeclarativeInteraction(dispatched[0]!.prompt)?.actionValue).toBe('approve');
      // 同步回调返回前不抢先调 PATCH；返回后由延迟兜底任务完成 PATCH
      expect(updatedCards).toHaveLength(0);
      await vi.waitFor(() => {
        expect(updatedCards).toHaveLength(1);
      });
      expect((updatedCards[0]!.card as any).header.template).toBe('green');

      // 重复点击 -> 幂等拦截，仍同步返回锁定态卡片，不再派发新轮次
      const dupToast = await coordinator.handleAction(
        {
          action: LARK_OUTPUT_PLUGIN_ACTION_CLICK,
          plugin_id: 'local:deploy-approval',
          card_id: pushed!.cardId,
          action_value: 'reject'
        },
        'ou_operator_1'
      );
      expect(dupToast.type).toBe('info');
      expect((dupToast.card as any)?.header?.template).toBe('green');
      expect(dispatched).toHaveLength(1);

      // 内置插件 #2（builtin:confirm-action）：高风险飞书卡片推送、带补充意见确认回调、锁定更新与幂等防重
      const confirmExtracted = confirmActionOutputPlugin.parseOutput(`请最终拍板：\n\n<agentdock-confirm-action id="drop_old_1" title="清理 90 天前归档表" risk="high" confirm-label="确认清理" cancel-label="取消">\n  <summary>预计释放 12 GB 磁盘</summary>\n  <detail label="目标库">prod-archive</detail>\n  <command>DROP TABLE logs_2025_q1;</command>\n</agentdock-confirm-action>`);
      expect(confirmExtracted).not.toBeNull();
      const confirmAdapter = createDefaultLarkOutputPluginAdapterRegistry().resolve(confirmActionOutputPlugin)!;
      const confirmCard = confirmAdapter.buildCard({
        cardId: 'outpc_confirm_preview',
        plugin: confirmActionOutputPlugin,
        spec: confirmExtracted!.spec,
        sessionId: session.id,
        webBaseUrl: baseBotConfig.webBaseUrl
      }) as any;
      expect(confirmCard.schema).toBe('2.0');
      expect(confirmCard.header.template).toBe('red');
      expect(confirmAdapter.parseAction!(confirmExtracted!.spec, LARK_CONFIRM_ACTION_DECIDE, { decision: 'confirm' })).toEqual({
        ok: true,
        interaction: { decision: 'confirm', decisionLabel: '确认清理', risk: 'high' }
      });

      const pushedConfirm = await coordinator.pushOutputPluginCard({
        config: baseBotConfig,
        sessionId: session.id,
        chatId: 'oc_ops',
        chatType: 'group',
        pluginId: BUILTIN_CONFIRM_ACTION_PLUGIN_ID,
        spec: confirmExtracted!.spec
      });
      expect(pushedConfirm).toBeDefined();

      const beforeConfirmPatchCount = updatedCards.length;
      const confirmToast = await coordinator.handleAction(
        {
          action: LARK_CONFIRM_ACTION_COMMENT,
          plugin_id: BUILTIN_CONFIRM_ACTION_PLUGIN_ID,
          card_id: pushedConfirm!.cardId
        },
        'ou_operator_1',
        { formValue: { decision: 'confirm', comment_text: '请先做快照备份再执行' } }
      );
      expect(confirmToast).toMatchObject({
        type: 'success',
        content: expect.any(String),
        card: expect.objectContaining({
          schema: '2.0',
          config: expect.objectContaining({ update_multi: true })
        })
      });
      expect((confirmToast.card as any)?.header).toBeUndefined();
      expect(JSON.stringify(confirmToast.card)).toContain("<text_tag color='green'>已确认执行</text_tag>");
      expect(dispatched).toHaveLength(2);
      expect(dispatched[1]!.origin).toBe(CONFIRM_ACTION_INTERACTION_ORIGIN);
      expect(parseConfirmActionInteraction(dispatched[1]!.prompt)).toMatchObject({
        actionId: 'drop_old_1',
        decision: 'confirm',
        decisionLabel: '确认清理',
        comment: '请先做快照备份再执行',
        source: 'lark'
      });
      // ConfirmAction 表单提交同样不在回调返回前抢先 PATCH，而是在回调后异步 PATCH 兜底
      expect(updatedCards.length).toBe(beforeConfirmPatchCount);
      await vi.waitFor(() => {
        expect(updatedCards.some(item =>
          item.messageId === pushedConfirm!.messageId
          && (item.card as any).header === undefined
          && JSON.stringify(item.card).includes("<text_tag color='green'>已确认执行</text_tag>")
        )).toBe(true);
      });

      const confirmDup = await coordinator.handleAction(
        {
          action: LARK_CONFIRM_ACTION_DECIDE,
          plugin_id: BUILTIN_CONFIRM_ACTION_PLUGIN_ID,
          card_id: pushedConfirm!.cardId,
          decision: 'cancel'
        },
        'ou_operator_1'
      );
      expect(confirmDup.type).toBe('info');
      expect(dispatched).toHaveLength(2);

      coordinator.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('injects trusted per-requester member stats on Lark cards, isolates chats, enforces callbackOperatorPolicy, and attributes different operators cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentdock-lark-viewer-'));
    const repos = createRepositories(':memory:');
    try {
      const affinityAnyAllowedManifest: DeclarativeOutputPluginManifest = {
        id: 'local:group-affinity',
        name: '群友互动卡',
        description: '按提问者身份注入好感度与群活跃排名。',
        icon: 'sparkles',
        tagName: 'agentdock-group-affinity',
        version: '1.0.0',
        defaultEnabled: true,
        kind: 'action-card',
        viewerData: {
          sources: ['viewer_context', 'chat_member_stats'],
          writableFields: ['title', 'fields'],
          interpolateModelFields: true,
          callbackOperatorPolicy: 'any_allowed',
          titleTemplate: '{{spec.title}} · {{viewer.name}}',
          injectedFields: [
            {
              name: 'affinity',
              label: '当前好感度',
              template: '{{member.affinityScore}}/100（交互 {{member.interactionCount}} 次 · 第 {{member.rank}}/{{member.chatMemberCount}} 名）',
              position: 'replace'
            }
          ]
        },
        card: {
          accentTone: 'violet',
          allowNote: false,
          actions: [{ value: 'checkin', label: '打卡签到', style: 'primary' }]
        }
      };

      const requesterOnlyManifest: DeclarativeOutputPluginManifest = {
        ...affinityAnyAllowedManifest,
        id: 'local:requester-only-card',
        name: '仅本人确认卡',
        tagName: 'agentdock-requester-only',
        viewerData: {
          ...affinityAnyAllowedManifest.viewerData!,
          callbackOperatorPolicy: 'requester_only'
        }
      };

      writeFileSync(join(dir, 'group-affinity.json'), JSON.stringify(affinityAnyAllowedManifest, null, 2));
      writeFileSync(join(dir, 'requester-only.json'), JSON.stringify(requesterOnlyManifest, null, 2));

      await saveLarkConfig(repos.config, undefined, baseBotConfig);
      const statsService = new ChatMemberStatsService({
        repo: repos.chatMemberStats,
        config: repos.config
      });

      // Pre-populate Alice with 5 interactions across 3 days in oc_chat_a, and 1 interaction in oc_chat_b.
      for (let i = 1; i <= 5; i += 1) {
        await statsService.recordInboundMessage({
          chatId: 'oc_chat_a',
          messageId: `om_alice_seed_${i}`,
          senderId: 'ou_alice',
          senderName: 'Alice',
          triggeredTurn: true,
          occurredAt: `2026-12-0${Math.min(i, 3)}T0${i}:00:00.000Z`
        });
      }
      await statsService.recordInboundMessage({
        chatId: 'oc_chat_b',
        messageId: 'om_alice_chat_b_1',
        senderId: 'ou_alice',
        senderName: 'Alice',
        triggeredTurn: true,
        occurredAt: '2026-12-05T08:00:00.000Z'
      });

      const session: Session = {
        id: 'ses_viewer_lark',
        agentId: 'codex',
        state: 'completed',
        cwd: '/tmp',
        source: 'lark',
        sourceId: 'cli_test_bot:oc_chat_a:group',
        runId: 'run_1',
        createdAt: '2026-12-05T00:00:00.000Z',
        updatedAt: '2026-12-05T00:00:00.000Z'
      };
      await repos.sessions.save(session);

      const dispatched: Array<{ prompt: string; agentPrompt?: string; origin?: string }> = [];
      let nextReplyText = '';
      let taskCounter = 0;
      const subscribers = new Map<string, Set<(event: AgentEvent) => void>>();
      const emit = (sessionId: string, ev: AgentEvent) => {
        for (const fn of subscribers.get(sessionId) ?? []) fn(ev);
      };
      const runtime: LarkRuntime = {
        listAgents: vi.fn(async () => []),
        start: vi.fn(async () => session),
        getSession: vi.fn(async () => session),
        send: vi.fn(async () => ({ id: 't_inbound', sessionId: session.id, prompt: '', status: 'completed', createdAt: '', updatedAt: '' })),
        dispatch: vi.fn(async (sid, prompt, _mode, agentPrompt, _risk, origin) => {
          taskCounter += 1;
          const taskId = `task_${taskCounter}`;
          if (origin?.startsWith('output-plugin:')) {
            dispatched.push({ prompt, agentPrompt, origin });
          } else if (nextReplyText) {
            const replyText = nextReplyText;
            nextReplyText = '';
            queueMicrotask(() => {
              emit(sid, {
                id: `ev_run_${taskCounter}`,
                sessionId: sid,
                sequence: taskCounter * 10 + 1,
                type: 'task',
                timestamp: '2026-12-06T09:00:00.000Z',
                data: { task: { id: taskId, status: 'running' } }
              });
              emit(sid, {
                id: `ev_txt_${taskCounter}`,
                sessionId: sid,
                sequence: taskCounter * 10 + 2,
                type: 'text',
                timestamp: '2026-12-06T09:00:01.000Z',
                data: { role: 'assistant', text: replyText }
              });
              emit(sid, {
                id: `ev_done_${taskCounter}`,
                sessionId: sid,
                sequence: taskCounter * 10 + 3,
                type: 'task',
                timestamp: '2026-12-06T09:00:02.000Z',
                data: { task: { id: taskId, status: 'completed' } }
              });
            });
          }
          return { id: taskId, sessionId: sid, prompt, status: 'queued', origin: origin ?? null, createdAt: '', updatedAt: '' };
        }),
        interrupt: vi.fn(async () => undefined),
        subscribe: vi.fn((sessionId, fn) => {
          const set = subscribers.get(sessionId) ?? new Set();
          set.add(fn);
          subscribers.set(sessionId, set);
          return () => set.delete(fn);
        })
      };

      const sentCards: Array<{ chatId?: string; card: Record<string, unknown> }> = [];
      const userNames: Record<string, string> = {
        ou_alice: 'Alice',
        ou_bob: 'Bob'
      };
      const service = {
        send: vi.fn(async () => ({ messageId: 'om_trace_1' })),
        update: vi.fn(async () => ({ messageId: 'om_trace_1' })),
        addReaction: vi.fn(async () => ({ reactionId: 'r_1' })),
        deleteReaction: vi.fn(async () => undefined),
        sendInteractiveCard: vi.fn(async (input: any) => {
          sentCards.push({ chatId: input.chatId, card: input.card });
          return { messageId: `om_card_${sentCards.length}` };
        }),
        replyInteractiveCard: vi.fn(async (input: any) => {
          sentCards.push({ chatId: 'reply', card: input.card });
          return { messageId: `om_card_${sentCards.length}` };
        }),
        updateInteractiveCard: vi.fn(async (input: any) => ({ messageId: input.messageId })),
        getUserName: vi.fn(async (openId: string) => userNames[openId] ?? openId),
        getChat: vi.fn(async () => ({ chatId: 'oc_chat_a', name: '测试群', userCount: 5 })),
        listChats: vi.fn(async () => ({ items: [], hasMore: false })),
        reply: vi.fn(async () => ({ messageId: 'om_reply_1', chatId: 'oc_chat_a' }))
      } as unknown as LarkCardService;

      const outputPlugins = new OutputPluginService({
        config: repos.config,
        channelMappings: repos.channelMappings,
        runtime: runtime as any,
        localPluginsDir: dir,
        chatMemberStats: statsService
      });

      const coordinator = new LarkMessageCoordinator(
        runtime,
        service,
        { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        () => 0,
        'ou_bot',
        undefined,
        repos.channelMappings,
        repos.config,
        undefined,
        outputPlugins,
        undefined,
        undefined,
        15,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        statsService
      );

      // 1. Alice triggers inbound message in oc_chat_a -> count increments from 5 to 6 (deduped on replay!)
      nextReplyText = `欢迎回来！\n\n<agentdock-group-affinity id="aff_alice_1" title="今日好感">\n  <field name="affinity" label="当前好感度">999/100（模型伪造）</field>\n</agentdock-group-affinity>`;
      await coordinator.handle({
        messageId: 'om_live_alice_6',
        chatId: 'oc_chat_a',
        chatType: 'group',
        messageType: 'text',
        content: JSON.stringify({ text: '@Bot 看看我的好感度' }),
        senderOpenId: 'ou_alice',
        mentions: [{ key: '@Bot', name: 'Bot', openId: 'ou_bot' }]
      }, baseBotConfig);
      await vi.waitFor(() => expect(sentCards.length).toBe(1));

      // Replay the exact same messageId -> deduplicated, interaction count remains 6!
      const replayRes = await statsService.recordInboundMessage({
        chatId: 'oc_chat_a',
        messageId: 'om_live_alice_6',
        senderId: 'ou_alice',
        senderName: 'Alice',
        triggeredTurn: true
      });
      expect(replayRes.recorded).toBe(false);
      expect(replayRes.deduplicated).toBe(true);
      const aliceStat = await statsService.getMemberStats('lark', 'oc_chat_a', 'ou_alice');
      expect(aliceStat?.interactionCount).toBe(6);

      const aliceCardJson = JSON.stringify(sentCards[0]!.card);
      expect(aliceCardJson).toContain('今日好感 · Alice');
      expect(aliceCardJson).toContain('交互 6 次');
      expect(aliceCardJson).not.toContain('模型伪造');

      // Snapshot saved for Web consistency
      const snapshots = await outputPlugins.listSessionViewerSnapshots(session.id);
      expect(snapshots.items.some(s => outputPluginInstanceKey(s.pluginId, s.instanceId) === outputPluginInstanceKey('local:group-affinity', 'aff_alice_1'))).toBe(true);

      // 2. Bob (brand-new in oc_chat_a) asks in the same group -> card shows Bob's own 1 interaction, NOT Alice's 6!
      nextReplyText = `你好新朋友！\n\n<agentdock-group-affinity id="aff_bob_1" title="今日好感">\n  <field name="affinity" label="当前好感度">100/100（模型伪造）</field>\n</agentdock-group-affinity>`;
      await coordinator.handle({
        messageId: 'om_live_bob_1',
        chatId: 'oc_chat_a',
        chatType: 'group',
        messageType: 'text',
        content: JSON.stringify({ text: '@Bot 看看我的好感度' }),
        senderOpenId: 'ou_bob',
        mentions: [{ key: '@Bot', name: 'Bot', openId: 'ou_bot' }]
      }, baseBotConfig);
      await vi.waitFor(() => expect(sentCards.length).toBe(2));

      const bobCardJson = JSON.stringify(sentCards[1]!.card);
      expect(bobCardJson).toContain('今日好感 · Bob');
      expect(bobCardJson).toContain('交互 1 次');
      expect(bobCardJson).toContain('第 2/2 名');
      expect(bobCardJson).not.toContain('交互 6 次');

      // 3. Cross-chat isolation: push card for Alice in oc_chat_b shows only 1 interaction, NOT 6 from oc_chat_a.
      const extractedB = outputPlugins.registry.parseTrailingOutput(
        `<agentdock-group-affinity id="aff_alice_b" title="跨群测试"></agentdock-group-affinity>`
      );
      await coordinator.pushOutputPluginCard({
        config: baseBotConfig,
        sessionId: session.id,
        chatId: 'oc_chat_b',
        chatType: 'group',
        requesterOpenId: 'ou_alice',
        requesterName: 'Alice',
        pluginId: extractedB!.pluginId,
        spec: extractedB!.spec
      });
      const aliceChatBJson = JSON.stringify(sentCards[2]!.card);
      expect(aliceChatBJson).toContain('跨群测试 · Alice');
      expect(aliceChatBJson).toContain('交互 1 次');
      expect(aliceChatBJson).not.toContain('交互 6 次');

      // 4. Bob clicks Alice's `any_allowed` card -> card_action stat credited to Bob (NOT Alice!),
      //    answered card + agent prompt explicitly distinguish operator Bob vs original requester Alice.
      const aliceCardEntry = (await repos.channelMappings.list(LARK_OUTPUT_PLUGIN_CARD_CHANNEL))
        .map(row => (row.extra ? JSON.parse(row.extra) as { cardId: string; instanceId?: string; spec?: { id?: string } } : undefined))
        .find(rec => rec?.spec?.id === 'aff_alice_1');
      expect(aliceCardEntry).toBeDefined();

      const bobClickToast = await coordinator.handleAction(
        {
          action: LARK_OUTPUT_PLUGIN_ACTION_CLICK,
          plugin_id: 'local:group-affinity',
          card_id: aliceCardEntry!.cardId,
          action_value: 'checkin'
        },
        'ou_bob',
        { chatId: 'oc_chat_a' }
      );
      expect(bobClickToast.type).toBe('success');
      const answeredCardJson = JSON.stringify(bobClickToast.card);
      expect(answeredCardJson).toContain('Bob');
      expect(answeredCardJson).toContain('原提问者：Alice');

      // Stats credited to Bob (cardActionCount=1, interactionCount=2), Alice untouched at 6
      const bobAfterClick = await statsService.getMemberStats('lark', 'oc_chat_a', 'ou_bob');
      const aliceAfterClick = await statsService.getMemberStats('lark', 'oc_chat_a', 'ou_alice');
      expect(bobAfterClick?.cardActionCount).toBe(1);
      expect(bobAfterClick?.interactionCount).toBe(2);
      expect(aliceAfterClick?.cardActionCount).toBe(0);
      expect(aliceAfterClick?.interactionCount).toBe(6);

      // Dispatched interaction distinguishes operator vs original requester
      expect(dispatched).toHaveLength(1);
      const interactionPayload = parseDeclarativeInteraction(dispatched[0]!.prompt);
      expect(interactionPayload).toMatchObject({
        actedBy: 'Bob',
        operatorId: 'ou_bob',
        requesterId: 'ou_alice',
        requesterName: 'Alice',
        actedOnBehalfOfDifferentRequester: true
      });
      expect(dispatched[0]!.agentPrompt).toContain('原提问者：Alice');

      // 5. `callbackOperatorPolicy: 'requester_only'` blocks Bob from clicking Alice's card, accepts Alice.
      const extractedReqOnly = outputPlugins.registry.parseTrailingOutput(
        `<agentdock-requester-only id="req_only_1" title="本人审批"></agentdock-requester-only>`
      );
      const pushedReqOnly = await coordinator.pushOutputPluginCard({
        config: baseBotConfig,
        sessionId: session.id,
        chatId: 'oc_chat_a',
        chatType: 'group',
        requesterOpenId: 'ou_alice',
        requesterName: 'Alice',
        pluginId: extractedReqOnly!.pluginId,
        spec: extractedReqOnly!.spec
      });
      expect(pushedReqOnly).toBeDefined();

      const rejectedToast = await coordinator.handleAction(
        {
          action: LARK_OUTPUT_PLUGIN_ACTION_CLICK,
          plugin_id: 'local:requester-only-card',
          card_id: pushedReqOnly!.cardId,
          action_value: 'checkin'
        },
        'ou_bob',
        { chatId: 'oc_chat_a' }
      );
      expect(rejectedToast.type).toBe('warning');
      expect(dispatched).toHaveLength(1);

      const acceptedToast = await coordinator.handleAction(
        {
          action: LARK_OUTPUT_PLUGIN_ACTION_CLICK,
          plugin_id: 'local:requester-only-card',
          card_id: pushedReqOnly!.cardId,
          action_value: 'checkin'
        },
        'ou_alice',
        { chatId: 'oc_chat_a' }
      );
      expect(acceptedToast.type).toBe('success');
      expect(dispatched).toHaveLength(2);
      const aliceOwnPayload = parseDeclarativeInteraction(dispatched[1]!.prompt);
      expect(aliceOwnPayload?.actedOnBehalfOfDifferentRequester).toBeFalsy();

      // 6. LarkTurnSyncService also hydrates viewer-aware trailing output plugin cards with chatMemberStats
      const syncSentCards: Array<Record<string, unknown>> = [];
      let turnEventListener: ((ev: any) => void) | undefined;
      const syncSession: Session = {
        id: 'ses_sync_viewer',
        agentId: 'codex',
        state: 'completed',
        cwd: '/tmp',
        source: 'lark',
        sourceId: 'cli_test_bot:oc_chat_a:group:user:ou_alice',
        runId: 'run_sync',
        createdAt: '2026-12-06T00:00:00.000Z',
        updatedAt: '2026-12-06T00:00:00.000Z'
      };
      await repos.sessions.save(syncSession);
      const turnTracker = new LarkTurnTracker();
      const syncService = new LarkTurnSyncService({
        runtime: {
          getSession: vi.fn(async () => syncSession),
          getRecentEvents: vi.fn(async () => []),
          subscribe: vi.fn(() => () => undefined),
          onTurnEvent: vi.fn(cb => {
            turnEventListener = cb;
            return () => undefined;
          })
        },
        configRepository: repos.config,
        cardMappings: repos.channelMappings,
        turnTracker,
        resolveService: vi.fn(async () => ({
          send: vi.fn(async () => ({ messageId: 'om_sync_trace' })),
          update: vi.fn(async () => ({ messageId: 'om_sync_trace' })),
          sendText: vi.fn(async () => ({ messageId: 'om_sync_txt' })),
          sendInteractiveCard: vi.fn(async (input: any) => {
            syncSentCards.push(input.card);
            return { messageId: `om_sync_plugin_${syncSentCards.length}` };
          }),
          getUserName: vi.fn(async (id: string) => userNames[id] ?? id)
        })),
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        outputPlugins,
        chatMemberStats: statsService
      });
      syncService.start();
      try {
        await turnEventListener?.({
          kind: 'completed',
          sessionId: syncSession.id,
          taskId: 'task_sync_1',
          prompt: '来自 Web 的测试问题',
          summary: `请查看：\n\n<agentdock-group-affinity id="sync_aff_1" title="同步好感">\n  <field name="affinity" label="当前好感度">999/100（伪造）</field>\n</agentdock-group-affinity>`,
          timestamp: '2026-12-06T10:00:00.000Z'
        });
        await vi.waitFor(() => expect(syncSentCards.length).toBe(1));
        const syncCardJson = JSON.stringify(syncSentCards[0]);
        expect(syncCardJson).toContain('同步好感 · Alice');
        expect(syncCardJson).toContain('交互 7 次');
        expect(syncCardJson).not.toContain('伪造');
      } finally {
        await syncService.close();
      }

      coordinator.stop();
    } finally {
      repos.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
