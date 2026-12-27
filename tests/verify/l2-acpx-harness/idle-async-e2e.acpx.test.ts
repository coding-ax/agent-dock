import { describe, expect, it, vi } from 'vitest';
import {
  ACP_ASYNC_UPDATE_ORIGIN,
  ACP_IDLE_ASYNC_EVENT_SOURCE,
  type AgentEvent,
  type RuntimeTurnEvent
} from '@agent-dock/agent-dock-shared';
import { saveLarkConfig } from '../../../apps/server/src/lark/config.js';
import { larkHandoverChannel } from '../../../apps/server/src/lark/handover-binding.js';
import { LarkTurnTracker } from '../../../apps/server/src/lark/turn-tracker.js';
import { LarkTurnSyncService, type LarkTurnSyncCardPort } from '../../../apps/server/src/lark/turn-sync.js';
import { appendTrigger, createRealAcpxHarness, waitForCondition } from './_acpx-harness.js';

describe('L2-A: real stdio idle-async end-to-end (acpx onAcpMessage -> Runtime -> SQLite -> SSE -> LarkTurnSync)', () => {
  it('filters cross-session & housekeeping frames, redacts secrets, deduplicates, delivers to SSE + LarkTurnSync & preserves new_turn ordering', async () => {
    const h = await createRealAcpxHarness({
      prefix: 'ad-l2a-idle-async-',
      agentId: 'antigravity-idle',
      agentOverrides: {
        env: {
          AGENTDOCK_ACP_IDLE_DEBOUNCE_MS: '120'
        }
      },
      scenario: {
        sessionIdPrefix: 'idle-acp',
        defaultTurn: { replyText: 'Main turn done: {{prompt}}' }
      }
    });

    await saveLarkConfig(h.repos.config, undefined, {
      appId: 'cli_l2a_bot',
      appSecret: 'sec_l2a_test',
      name: 'L2A Bot',
      defaultAgentId: h.agent.id,
      listening: true,
      pushIntervalMs: 500
    });

    const sentCards: Array<Record<string, unknown>> = [];
    const cardPort: LarkTurnSyncCardPort = {
      send: vi.fn(async input => {
        sentCards.push(input as unknown as Record<string, unknown>);
        return { messageId: `om_async_${sentCards.length}`, chatId: input.chatId ?? input.receiveId ?? 'oc_idle_async_chat' };
      }),
      reply: vi.fn(async () => ({ messageId: 'om_reply_1', chatId: 'oc_idle_async_chat' })),
      update: vi.fn(async input => ({ messageId: input.messageId, chatId: 'oc_idle_async_chat' })),
      sendText: vi.fn(async input => ({ messageId: 'om_text_1', chatId: input.chatId ?? input.receiveId ?? 'oc_idle_async_chat' })),
      replyText: vi.fn(async () => ({ messageId: 'om_reply_text_1', chatId: 'oc_idle_async_chat' })),
      sendInteractiveCard: vi.fn(async input => ({ messageId: 'om_ic_1', chatId: input.chatId ?? input.receiveId ?? 'oc_idle_async_chat' })),
      replyInteractiveCard: vi.fn(async () => ({ messageId: 'om_ric_1', chatId: 'oc_idle_async_chat' })),
      listChatMessages: vi.fn(async () => ({ items: [], hasMore: false }))
    };

    const larkSync = new LarkTurnSyncService({
      runtime: h.runtime,
      configRepository: h.repos.config,
      cardMappings: h.repos.channelMappings,
      turnTracker: new LarkTurnTracker(),
      resolveService: async () => cardPort,
      log: { info: () => undefined, warn: () => undefined, error: () => undefined }
    });
    larkSync.start();

    const liveEvents: AgentEvent[] = [];
    const turnEvents: RuntimeTurnEvent[] = [];
    const unsubTurn = h.runtime.onTurnEvent(ev => turnEvents.push(ev));

    try {
      const session = await h.runtime.start({ agentId: h.agent.id, cwd: h.dir });
      // Bind session to mock Lark handover group so LarkTurnSyncService syncs acp-async notifications
      const channel = larkHandoverChannel('cli_l2a_bot');
      await h.repos.channelMappings.save({
        id: `${channel}:oc_idle_async_chat`,
        channel,
        externalId: 'oc_idle_async_chat',
        sessionId: session.id,
        extra: JSON.stringify({
          appId: 'cli_l2a_bot',
          chatId: 'oc_idle_async_chat',
          sessionId: session.id,
          name: 'L2A Async Group'
        }),
        createdAt: new Date().toISOString()
      });

      const unsubLive = h.runtime.subscribe(session.id, ev => liveEvents.push(ev));
      try {
        const t1 = await h.runtime.send(session.id, 'launch background worker');
        expect(t1.status).toBe('completed');
        expect(t1.finalText).toBe('Main turn done: launch background worker');

        await new Promise(resolve => setTimeout(resolve, 80));

        // 1. Inject cross-session noise + housekeeping usage_update (must be ignored)
        appendTrigger(h.triggerFilePath, {
          action: 'emit_update',
          sessionId: 'foreign-session-999',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'FOREIGN LEAK' } }
        });
        appendTrigger(h.triggerFilePath, {
          action: 'emit_update',
          update: { sessionUpdate: 'usage_update', used: 500 }
        });

        // 2. Inject real idle async failure with secret credential + chunked assistant text
        const emitFailure = () => {
          appendTrigger(h.triggerFilePath, {
            action: 'emit_update',
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'bg-daemon-1',
              title: 'nightly sync',
              status: 'failed',
              rawOutput: 'Authorization: Bearer sk-live-secret-abcdef123456 exited with code 2'
            }
          });
          appendTrigger(h.triggerFilePath, {
            action: 'emit_update',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Nightly sync ' } }
          });
          appendTrigger(h.triggerFilePath, {
            action: 'emit_update',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'failed due to auth.' } }
          });
        };
        emitFailure();

        // Wait for live SSE event + SQLite persistence + RuntimeTurnEvent
        await waitForCondition(() =>
          liveEvents.some(e => e.type === 'text' && (e.data as any)?.source === ACP_IDLE_ASYNC_EVENT_SOURCE)
        );
        await waitForCondition(() => turnEvents.some(e => e.taskOrigin === ACP_ASYNC_UPDATE_ORIGIN));

        // 3. Emit exact duplicate within 60s dedup window -> must NOT produce a second persisted event
        emitFailure();
        await new Promise(resolve => setTimeout(resolve, 450));

        const persistedEvents = await h.runtime.getEvents(session.id);
        const asyncEvents = persistedEvents.filter(
          e => e.type === 'text' && (e.data as any)?.source === ACP_IDLE_ASYNC_EVENT_SOURCE
        );
        expect(asyncEvents).toHaveLength(1);
        const serialized = JSON.stringify(asyncEvents[0]);
        expect(serialized).toContain('Nightly sync failed due to auth.');
        expect(serialized).toContain('[REDACTED]');
        expect(serialized).not.toContain('sk-live-secret-abcdef123456');
        expect(serialized).not.toContain('FOREIGN LEAK');

        // Verify LarkTurnSyncService synced an async notification card without secret leakage
        await waitForCondition(() =>
          sentCards.some(c => JSON.stringify(c).includes('Nightly sync failed due to auth.')),
        5_000
        );
        const asyncCard = sentCards.find(c => JSON.stringify(c).includes('Nightly sync failed due to auth.'));
        expect(asyncCard).toBeDefined();
        expect(JSON.stringify(asyncCard)).not.toContain('sk-live-secret-abcdef123456');

        // 4. Emit another idle update right before a new user turn -> flush('new_turn') must order asyncEvent.sequence < nextUserAnchor.sequence
        appendTrigger(h.triggerFilePath, {
          action: 'emit_update',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Background job 2 completed cleanly.' }
          }
        });
        await new Promise(resolve => setTimeout(resolve, 60));

        const t2 = await h.runtime.send(session.id, 'next user question');
        expect(t2.status).toBe('completed');

        const allEvents = await h.runtime.getEvents(session.id);
        const secondAsync = allEvents.find(
          e => e.type === 'text' && String((e.data as any)?.text ?? '').includes('Background job 2 completed cleanly.')
        );
        const nextUserAnchor = allEvents.find(
          e => e.type === 'text' && (e.data as any)?.role === 'user' && (e.data as any)?.text === 'next user question'
        );
        expect(secondAsync).toBeDefined();
        expect(nextUserAnchor).toBeDefined();
        expect(secondAsync!.sequence).toBeLessThan(nextUserAnchor!.sequence);
      } finally {
        unsubLive();
      }
    } finally {
      unsubTurn();
      await larkSync.close();
      await h.cleanup();
    }
  });
});
