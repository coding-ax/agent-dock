import { describe, expect, it, vi } from 'vitest';
import { AcpIdleAsyncBridge, isModelUnavailableError } from '@agent-dock/agent-dock-acp-client';
import {
  ACP_ASYNC_UPDATE_ORIGIN,
  ACP_IDLE_ASYNC_EVENT_SOURCE,
  antigravityAuthErrorPattern,
  extractUnmanagedBackgroundNotice
} from '@agent-dock/agent-dock-shared';
import {
  buildSessionContextBridge,
  isRecoverableTurnSessionError
} from '@agent-dock/agent-dock-runtime';
import { createL1RuntimeHarness, makeMockAgent } from './_deterministic-harness.js';

describe('L1 RT-06: idle async notification bridge state machine (#160 stage 2)', () => {
  it('mutes in-turn frames, filters cross-session & housekeeping, redacts secrets, deduplicates within 60s, and orders flush before next turn', async () => {
    vi.useFakeTimers();
    const h = createL1RuntimeHarness({
      onSend: async ({ prompt, emit }) => {
        emit({ type: 'text', data: { text: `turn-reply:${prompt}` } });
        emit({ type: 'completed', data: { stopReason: 'end_turn' } });
      }
    });

    try {
      await h.init();
      const session = await h.runtime.start({ agentId: 'mock' });
      const t1 = await h.runtime.send(session.id, 'kick off');
      expect(t1.status).toBe('completed');
      const stateAfterTurn1 = (await h.runtime.getSession(session.id))?.state;
      expect(stateAfterTurn1).toBe('completed');

      const driverRec = h.latestDriver()!;
      const bridge = new AcpIdleAsyncBridge({
        debounceMs: 100,
        maxWaitMs: 500,
        onUpdate: update => {
          driverRec.emit({ type: 'idle_async_update', data: update });
        }
      });
      bridge.setActiveSessionId('acp-live-1');
      bridge.setReady(true);

      // 1. While inTurn=true, wire updates are strictly muted
      bridge.setInTurn(true);
      bridge.observeWireMessage('inbound', {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'acp-live-1',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'must not double emit' } }
        }
      });
      await vi.advanceTimersByTimeAsync(200);
      expect(bridge.hasPending()).toBe(false);

      // 2. Idle: cross-session & housekeeping updates are silently ignored
      bridge.setInTurn(false);
      bridge.observeWireMessage('inbound', {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'acp-OTHER',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'wrong session' } }
        }
      });
      bridge.observeWireMessage('inbound', {
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: 'acp-live-1', update: { sessionUpdate: 'usage_update', used: 999 } }
      });

      // 3. Idle failure with secret -> redacted, persisted with source='acp_idle_async', emits acp-async RuntimeTurnEvent
      const emitSecretFailure = () => {
        bridge.observeWireMessage('inbound', {
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'acp-live-1',
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'bg-job-9',
              title: 'sync job',
              status: 'failed',
              rawOutput: 'api_key=sk-secret999988887777 exit code 1'
            }
          }
        });
        bridge.observeWireMessage('inbound', {
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'acp-live-1',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Background job failed.' } }
          }
        });
      };

      emitSecretFailure();
      await vi.advanceTimersByTimeAsync(300);

      // Duplicate within 60s window must be deduplicated by runtime
      emitSecretFailure();
      await vi.advanceTimersByTimeAsync(300);

      // Allow runtime microtask queue to flush DB writes
      vi.useRealTimers();
      await h.waitForCondition(async () => {
        const evs = await h.runtime.getEvents(session.id);
        return evs.some(e => e.type === 'text' && (e.data as any)?.source === ACP_IDLE_ASYNC_EVENT_SOURCE);
      });

      const eventsAfterFail = await h.runtime.getEvents(session.id);
      const asyncEvents = eventsAfterFail.filter(e => e.type === 'text' && (e.data as any)?.source === ACP_IDLE_ASYNC_EVENT_SOURCE);
      expect(asyncEvents).toHaveLength(1);
      expect(JSON.stringify(asyncEvents[0])).toContain('[REDACTED]');
      expect(JSON.stringify(asyncEvents[0])).not.toContain('sk-secret999988887777');
      // Session state must remain untouched ('completed')
      expect((await h.runtime.getSession(session.id))?.state).toBe('completed');

      const asyncTurnEvent = h.turnEvents.find(e => e.taskOrigin === ACP_ASYNC_UPDATE_ORIGIN);
      expect(asyncTurnEvent).toBeDefined();
      expect(asyncTurnEvent?.durationMs).toBeUndefined();

      // 4. Buffered idle update flushed via flush('new_turn') MUST precede the next user turn anchor
      bridge.observeWireMessage('inbound', {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'acp-live-1',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Background job 2 completed.' } }
        }
      });
      bridge.flush('new_turn');
      await h.runtime.send(session.id, 'next user message');

      const finalEvents = await h.runtime.getEvents(session.id);
      const secondAsync = finalEvents.find(e => e.type === 'text' && String((e.data as any)?.text ?? '').includes('Background job 2 completed'));
      const nextUserAnchor = finalEvents.find(e => e.type === 'text' && (e.data as any)?.role === 'user' && (e.data as any)?.text === 'next user message');
      expect(secondAsync).toBeDefined();
      expect(nextUserAnchor).toBeDefined();
      expect(secondAsync!.sequence).toBeLessThan(nextUserAnchor!.sequence);
    } finally {
      vi.useRealTimers();
      await h.cleanup();
    }
  });
});

describe('L1 RT-07: gateway/model switching, 403/400 recovery boundaries & Antigravity 401 eviction', () => {
  it('rebuilds once after cross-gateway 400 thinking.signature / encrypted_content, never rebuilds on 429/401/quota/timeout/region-403, and evicts on Antigravity 401 authErrorPattern', async () => {
    // 1. Classification boundaries
    expect(isRecoverableTurnSessionError('400 invalid_request_error: Invalid signature in thinking block', { recentlySwitched: false })).toBe(true);
    expect(isRecoverableTurnSessionError('invalid encrypted_content in reasoning item', { recentlySwitched: false })).toBe(true);
    expect(isRecoverableTurnSessionError('429 Too Many Requests', { recentlySwitched: true })).toBe(false);
    expect(isRecoverableTurnSessionError('401 Unauthorized', { recentlySwitched: true })).toBe(false);
    expect(isRecoverableTurnSessionError('insufficient_quota', { recentlySwitched: true })).toBe(false);
    expect(isRecoverableTurnSessionError('fetch failed: ECONNREFUSED', { recentlySwitched: true })).toBe(false);
    expect(isRecoverableTurnSessionError('timed out', { recentlySwitched: true })).toBe(false);
    expect(isRecoverableTurnSessionError('cancelled', { recentlySwitched: true })).toBe(false);
    expect(isModelUnavailableError(new Error('API error: 403 User location is not supported'))).toBe(false);
    expect(isModelUnavailableError(new Error("API error: 403 The requested model 'ep-1' is not available for this API key"))).toBe(true);

    // 2. Live setModel returning 'rebuilt' injects context bridge on next turn
    const h = createL1RuntimeHarness({
      agents: [
        makeMockAgent({
          id: 'antigravity',
          name: 'Antigravity',
          authErrorPattern: antigravityAuthErrorPattern
        })
      ],
      onSetModel: async () => 'rebuilt',
      onSend: async ({ prompt, emit }) => {
        if (prompt === 'trigger-401') {
          emit({ type: 'text', data: { text: '⚠ UNAUTHENTICATED (code 401): OAuth token expired' } });
          emit({ type: 'completed', data: { stopReason: 'end_turn' } });
          return;
        }
        emit({ type: 'text', data: { text: `ok:${prompt.slice(-16)}` } });
        emit({ type: 'completed', data: { stopReason: 'end_turn' } });
      }
    });

    try {
      await h.init();
      const session = await h.runtime.start({ agentId: 'antigravity' });
      await h.runtime.send(session.id, 'Remember key: SINGAPORE-1');

      await h.runtime.setModel(session.id, 'model-b');
      await h.runtime.send(session.id, 'Check after model switch');
      expect(h.allPrompts.at(-1)).toContain('<previous-conversation-summary');
      expect(h.allPrompts.at(-1)).toContain('SINGAPORE-1');

      // 3. Antigravity OAuth 401 detected via authErrorPattern -> task fails with 401 and evicts driver so next turn starts fresh
      const driverCountBefore401 = h.drivers.length;
      const failed401 = await h.runtime.send(session.id, 'trigger-401');
      expect(failed401.status).toBe('failed');
      expect(failed401.error ?? (await h.runtime.getSession(session.id))?.error).toContain('401');

      // Next turn creates a fresh driver instance (old 401 driver was evicted)
      const recovered = await h.runtime.send(session.id, 'after-reauth');
      expect(recovered.status).toBe('completed');
      expect(h.drivers.length).toBeGreaterThan(driverCountBefore401);
    } finally {
      await h.cleanup();
    }
  });
});

describe('L1 RT-08: task.finalText & unmanaged_background systemNotice boundary (#203 baseline on main)', () => {
  it('emits structured acpx_sync_guard status event, keeps systemNotice isolated from normal text stream, and preserves trailing XML cleanliness', async () => {
    let emitXmlMode = false;
    const h = createL1RuntimeHarness({
      onSend: async ({ prompt, emit }) => {
        if (prompt.includes('with-xml')) emitXmlMode = true;
        else if (prompt === 'start training') emitXmlMode = false;
        emit({
          type: 'tool_call',
          data: { id: 'bg-cmd-1', name: 'run_command', input: { CommandLine: 'python train.py', IsDaemon: true }, status: 'running' }
        });
        emit({
          type: 'tool_result',
          data: { id: 'bg-cmd-1', name: 'run_command', output: 'Command is still running in the background', status: 'completed' }
        });
        if (emitXmlMode) {
          emit({
            type: 'text',
            data: {
              text: 'Training started.\n\n<agentdock-confirm-action id="c1" title="Monitor"><summary>Watch?</summary></agentdock-confirm-action>'
            }
          });
        } else {
          emit({ type: 'text', data: { text: 'Started training in background.' } });
        }
        emit({ type: 'completed', data: { stopReason: 'end_turn' } });
      }
    });

    try {
      await h.init();
      const session = await h.runtime.start({ agentId: 'mock' });

      // Case A: plain text reply triggering acpx_sync_guard unmanaged_background_notice
      const tPlain = await h.runtime.send(session.id, 'start training');
      expect(tPlain.status).toBe('completed');
      const eventsPlain = await h.runtime.getEvents(session.id);

      // 1. Canonical structured status event is emitted and readable by extractUnmanagedBackgroundNotice()
      const extractedNotice = extractUnmanagedBackgroundNotice(eventsPlain);
      expect(extractedNotice).toBeTruthy();
      expect(extractedNotice).toContain('AgentDock 后台任务提醒');

      // 2. Notice text chunk (when emitted on current main) carries explicit systemNotice='unmanaged_background'
      //    and is NEVER coalesced into the model's own assistant text event.
      const assistantTextEvents = eventsPlain.filter(
        e => e.type === 'text' && (e.data as any)?.role !== 'user'
      );
      const noticeEvents = assistantTextEvents.filter(e => (e.data as any)?.systemNotice === 'unmanaged_background');
      const pureModelEvents = assistantTextEvents.filter(e => !(e.data as any)?.systemNotice);
      expect(pureModelEvents.some(e => String((e.data as any)?.text ?? '').includes('Started training in background.'))).toBe(true);
      expect(pureModelEvents.every(e => !String((e.data as any)?.text ?? '').includes('AgentDock 后台任务提醒'))).toBe(true);
      expect(noticeEvents.length).toBeLessThanOrEqual(1);

      // PR #204 tightening hook: once PR #204 merges (separating unmanaged_background notice from task.finalText
      // and stripping legacy notices in buildSessionContextBridge), enable strict purity assertions below:
      // expect(tPlain.finalText).not.toContain('AgentDock 后台任务提醒');
      // expect(buildSessionContextBridge([tPlain])).not.toContain('AgentDock 后台任务提醒');
      expect(typeof tPlain.finalText).toBe('string');
      expect(tPlain.finalText).toContain('Started training in background.');

      // Case B: trailing output-plugin XML keeps task.finalText strictly clean even on current main
      const tXml = await h.runtime.send(session.id, 'start training with-xml');
      expect(tXml.status).toBe('completed');
      expect(tXml.finalText).toContain('</agentdock-confirm-action>');
      expect(tXml.finalText).not.toContain('AgentDock 后台任务提醒');
      expect(buildSessionContextBridge([tXml])).not.toContain('AgentDock 后台任务提醒');
    } finally {
      await h.cleanup();
    }
  });
});
