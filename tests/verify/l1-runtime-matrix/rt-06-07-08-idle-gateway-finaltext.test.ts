import { describe, expect, it, vi } from 'vitest';
import { AcpIdleAsyncBridge, isModelUnavailableError } from '@agent-dock/agent-dock-acp-client';
import {
  ACP_ASYNC_UPDATE_ORIGIN,
  ACP_IDLE_ASYNC_EVENT_SOURCE,
  antigravityAuthErrorPattern,
  extractUnmanagedBackgroundNotice,
  extractUnmanagedBackgroundNoticeData,
  type TaskRecord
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

describe('L1 RT-08: task.finalText purity & structured unmanaged_background notice (#203 / PR #204)', () => {
  it('emits only structured acpx_sync_guard status event, never emits assistant/systemNotice text or pollutes task.finalText, and strips legacy notices in context bridge while preserving model-authored examples', async () => {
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

      // 1. Canonical structured status(state='acpx_sync_guard', phase='unmanaged_background_notice') is emitted
      const noticeStatusEvents = eventsPlain.filter(
        e => e.type === 'status'
          && (e.data as any)?.state === 'acpx_sync_guard'
          && (e.data as any)?.phase === 'unmanaged_background_notice'
      );
      expect(noticeStatusEvents.length).toBeGreaterThanOrEqual(1);
      const extractedData = extractUnmanagedBackgroundNoticeData(eventsPlain);
      expect(extractedData).toBeDefined();
      expect(extractedData?.tools).toMatchObject([
        { id: 'bg-cmd-1', name: 'run_command', kind: 'daemon_command', command: 'python train.py' }
      ]);
      const extractedNotice = extractUnmanagedBackgroundNotice(eventsPlain);
      expect(extractedNotice).toBeTruthy();
      expect(extractedNotice).toContain('AgentDock 系统提醒');
      expect(extractedNotice).toContain('不会**自动同步到会话');

      // 2. Runtime NEVER emits a fake role:'assistant' or systemNotice text event for the notice
      const nonUserTextEvents = eventsPlain.filter(
        e => e.type === 'text' && (e.data as any)?.role !== 'user'
      );
      expect(nonUserTextEvents.some(e => (e.data as any)?.systemNotice === 'unmanaged_background')).toBe(false);
      expect(nonUserTextEvents.some(e => (e.data as any)?.role === 'assistant')).toBe(false);
      expect(nonUserTextEvents.every(e => {
        const text = String((e.data as any)?.text ?? '');
        return !text.includes('AgentDock 系统提醒')
          && !text.includes('AgentDock 后台任务提醒')
          && !text.trimStart().startsWith('Warning:');
      })).toBe(true);
      expect(nonUserTextEvents.some(e => String((e.data as any)?.text ?? '').includes('Started training in background.'))).toBe(true);

      // 3. Strict task.finalText purity: never polluted by the notice
      expect(tPlain.finalText).toBe('Started training in background.');
      expect(tPlain.finalText).not.toContain('AgentDock 系统提醒');
      expect(tPlain.finalText).not.toContain('AgentDock 后台任务提醒');
      const plainBridge = buildSessionContextBridge([tPlain]);
      expect(plainBridge).toContain('Started training in background.');
      expect(plainBridge).not.toContain('AgentDock 系统提醒');
      expect(plainBridge).not.toContain('AgentDock 后台任务提醒');

      // Case B: trailing output-plugin XML keeps task.finalText strictly clean and status-only
      const tXml = await h.runtime.send(session.id, 'start training with-xml');
      expect(tXml.status).toBe('completed');
      expect(tXml.finalText?.trim().endsWith('</agentdock-confirm-action>')).toBe(true);
      expect(tXml.finalText).not.toContain('AgentDock 系统提醒');
      expect(tXml.finalText).not.toContain('AgentDock 后台任务提醒');
      expect(buildSessionContextBridge([tXml])).not.toContain('AgentDock 系统提醒');
      expect(buildSessionContextBridge([tXml])).not.toContain('AgentDock 后台任务提醒');

      const eventsAll = await h.runtime.getEvents(session.id);
      expect(eventsAll.some(e => e.type === 'text' && (e.data as any)?.systemNotice === 'unmanaged_background')).toBe(false);
      expect(eventsAll.some(e => e.type === 'text' && String((e.data as any)?.text ?? '').trimStart().startsWith('Warning:'))).toBe(false);

      // Case C: historical pre-#204 task.finalText data is stripped cleanly in buildSessionContextBridge
      //         while genuine model-authored example notices remain intact
      const legacyNotice = '> **⚠ AgentDock 后台任务提醒**：检测到本轮可能依赖宿主内置后台异步通知。ACPX 按轮次收口，本轮结束后该后台任务的退出、报错或完成事件**不会**自动同步到当前会话，也**不会**推送飞书通知。如需长时间无人值守并自动回报，请改用 `agent-dock task start` 或 `agent-dock schedule`，或稍后主动查询日志/进度。';
      const legacyTasks: TaskRecord[] = [
        {
          id: 't-legacy-polluted',
          sessionId: session.id,
          prompt: '启动评估脚本',
          finalText: `已在后台启动 eval.py。\n\n${legacyNotice}`,
          status: 'completed',
          createdAt: '2026-01-01T00:00:01Z',
          updatedAt: '2026-01-01T00:00:02Z'
        },
        {
          id: 't-legacy-notice-only',
          sessionId: session.id,
          prompt: '仅含旧提醒的异常轮次',
          finalText: legacyNotice,
          status: 'interrupted',
          createdAt: '2026-01-01T00:00:03Z',
          updatedAt: '2026-01-01T00:00:04Z'
        },
        {
          id: 't-model-authored-example',
          sessionId: session.id,
          prompt: '帮我写一条系统提醒示例文案',
          finalText: '⚠ AgentDock 系统提醒：请先备份数据库，再运行 agent-dock task start。',
          status: 'completed',
          createdAt: '2026-01-01T00:00:05Z',
          updatedAt: '2026-01-01T00:00:06Z'
        }
      ];
      const legacyBridge = buildSessionContextBridge(legacyTasks);
      expect(legacyBridge).toContain('已在后台启动 eval.py。');
      expect(legacyBridge).not.toContain('AgentDock 后台任务提醒');
      expect(legacyBridge).not.toContain('ACPX 按轮次收口');
      expect(legacyBridge).not.toContain('仅含旧提醒的异常轮次');
      expect(legacyBridge).toContain('⚠ AgentDock 系统提醒：请先备份数据库，再运行 agent-dock task start。');
    } finally {
      await h.cleanup();
    }
  });
});
