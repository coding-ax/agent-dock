import { describe, expect, it, vi } from 'vitest';
import { resolveTurnTimeouts } from '@agent-dock/agent-dock-acp-client';
import {
  ACP_IDLE_ASYNC_EVENT_SOURCE,
  extractTrailingAskUserQuestion,
  mergeSessionOutputPluginsPatch,
  pickFinalAssistantText,
  unresolvedToolCallsAfterAnswer
} from '@agent-dock/agent-dock-shared';
import {
  ConsecutiveToolFailureTracker,
  StreamEventCoalescer,
  isCoalescableStreamDelta
} from '@agent-dock/agent-dock-runtime';
import { createDeferred, createL1RuntimeHarness } from './_deterministic-harness.js';

describe('L1 RT-03: stream coalescing boundaries, sealing & async persistence barrier', () => {
  it('coalesces within 2KB/250ms losslessly while isolating roles, taskIds, systemNotice, idle_async, Warning:, and agent_stream_error', async () => {
    vi.useFakeTimers();
    try {
      const appended: Array<{ type: string; data: Record<string, unknown> }> = [];
      let seq = 0;
      const coalescer = new StreamEventCoalescer({
        maxBytes: 2048,
        maxDelayMs: 250,
        append: async (sessionId, delta) => {
          appended.push({ type: delta.type, data: delta.data });
          return {
            id: `ev-${++seq}`,
            sessionId,
            sequence: seq,
            type: delta.type,
            data: delta.data,
            timestamp: new Date().toISOString()
          } as any;
        },
        enqueue: async (_sid, task) => task()
      });

      // Non-coalescable anchors & idle async notices must return false
      expect(isCoalescableStreamDelta({ type: 'text', data: { role: 'user', text: 'hi' } })).toBe(false);
      expect(isCoalescableStreamDelta({ type: 'text', data: { role: 'assistant', source: ACP_IDLE_ASYNC_EVENT_SOURCE, text: 'async' } })).toBe(false);
      expect(isCoalescableStreamDelta({ type: 'text', data: { role: 'assistant', text: 'hi' }, raw: 'raw' })).toBe(false);

      // Warning: must be sealed so subsequent normal answer is NEVER swallowed into the warning row
      await coalescer.write('s1', { type: 'text', data: { role: 'assistant', text: 'Warning: skill truncated' } });
      await coalescer.write('s1', { type: 'text', data: { role: 'assistant', text: 'Real answer part 1. ' } });
      await coalescer.write('s1', { type: 'text', data: { role: 'assistant', text: 'Real answer part 2.' } });

      // Different shape (systemNotice) forces flush and stays separate
      await coalescer.write('s1', { type: 'text', data: { role: 'assistant', systemNotice: 'unmanaged_background', text: 'System reminder' } });

      // Stream error seals independently
      await coalescer.write('s1', { type: 'text', data: { role: 'assistant', text: 'Error: RetriableError: WritableIterable is closed' } });
      await coalescer.write('s1', { type: 'text', data: { role: 'assistant', text: 'Recovered text' } });

      // Advance timer by 250ms to flush trailing buffered chunk
      await vi.advanceTimersByTimeAsync(260);

      expect(appended.map(a => a.data.text)).toEqual([
        'Warning: skill truncated',
        'Real answer part 1. Real answer part 2.',
        'System reminder',
        'Error: RetriableError: WritableIterable is closed',
        'Recovered text'
      ]);

      // Exceeding 2KB flushes immediately without waiting for timer
      const bigChunk = 'A'.repeat(2100);
      const flushedImmediate = await coalescer.write('s1', { type: 'text', data: { role: 'assistant', text: bigChunk } });
      expect(flushedImmediate).toBeDefined();
      expect((flushedImmediate?.data as any)?.text).toBe(bigChunk);
    } finally {
      vi.useRealTimers();
    }
  });

  it('waits for slow async events.append before publishing completed and keeps carriedOver tool calls from splitting answers', async () => {
    const appendGate = createDeferred<void>();
    const h = createL1RuntimeHarness({
      onSend: async ({ emit }) => {
        emit({ type: 'text', data: { text: 'Part 1 ' } });
        emit({ type: 'tool_call', data: { id: 'carried-1', name: 'old_tool', status: 'running', carriedOver: true } });
        emit({ type: 'text', data: { text: 'Part 2' } });
        emit({ type: 'completed', data: { stopReason: 'end_turn' } });
      }
    });

    try {
      await h.init();
      const session = await h.runtime.start({ agentId: 'mock' });
      const origAppend = h.repos.events.append.bind(h.repos.events);
      h.repos.events.append = vi.fn(async event => {
        if (event.type === 'text' && String((event.data as any)?.text ?? '').includes('Part 2')) {
          await appendGate.promise;
        }
        await origAppend(event);
      });

      let finished = false;
      const pendingTurn = h.runtime.send(session.id, 'stream barrier').then(res => {
        finished = true;
        return res;
      });
      await h.waitForCondition(() => (h.repos.events.append as any).mock.calls.some(
        (call: any[]) => call[0]?.type === 'text' && String(call[0]?.data?.text ?? '').includes('Part 2')
      ));
      await Promise.resolve();
      expect(finished).toBe(false);

      appendGate.resolve();
      const task = await pendingTurn;
      expect(task.status).toBe('completed');
      expect(task.finalText).toBe('Part 1 Part 2');
    } finally {
      await h.cleanup();
    }
  });
});

describe('L1 RT-04: tool correlation, tiered timeouts & ConsecutiveToolFailureTracker milestones', () => {
  it('enforces tool-outcome boundaries (pre-tool narration never promoted, post-answer pending tool fails, statusless update preserves terminal)', () => {
    // 1. Pre-tool narration followed by stuck tool -> empty finalText + unresolved tool
    const stuckEvents = [
      { type: 'text', data: { role: 'assistant', text: 'Let me inspect the repo' } },
      { type: 'tool_call', data: { id: 'tc-1', name: 'read', status: 'running' } }
    ];
    expect(pickFinalAssistantText(stuckEvents)).toBe('');
    expect(unresolvedToolCallsAfterAnswer(stuckEvents)).toEqual(['tc-1']);

    // 2. Completed tool followed by late statusless update does NOT revert terminal status
    const completedThenLate = [
      { type: 'tool_call', data: { id: 'tc-2', name: 'bash', status: 'running' } },
      { type: 'tool_result', data: { id: 'tc-2', name: 'bash', status: 'completed', output: 'ok' } },
      { type: 'tool_call', data: { id: 'tc-2', name: 'bash' } },
      { type: 'text', data: { role: 'assistant', text: 'Final verified answer' } }
    ];
    expect(pickFinalAssistantText(completedThenLate)).toBe('Final verified answer');
    expect(unresolvedToolCallsAfterAnswer(completedThenLate)).toEqual([]);

    // 3. Tiered timeouts: toolCall capped at 30min for 600s default, never inflated when timeout shrinks
    const defaultTimeouts = resolveTurnTimeouts(600);
    expect(defaultTimeouts.idle).toBe(600_000);
    expect(defaultTimeouts.toolCall).toBe(30 * 60_000);
    expect(resolveTurnTimeouts(45).idle).toBe(45_000);
    expect(resolveTurnTimeouts(45).toolCall).toBe(30 * 60_000);
  });

  it('triggers ConsecutiveToolFailureTracker at exact milestones [8,25,60,150] & [15,40,100] and resets on any completed tool', () => {
    const tracker = new ConsecutiveToolFailureTracker();
    const notFoundHits: number[] = [];
    for (let i = 1; i <= 155; i += 1) {
      const alert = tracker.recordToolResult({
        status: 'failed',
        name: 'ghost_tool',
        output: 'Tool ghost_tool not found'
      });
      if (alert) {
        expect(alert.failureKind).toBe('tool_not_found');
        notFoundHits.push(alert.consecutiveCount);
      }
    }
    expect(notFoundHits).toEqual([8, 25, 60, 150]);

    // Any completed tool immediately resets counter
    expect(tracker.recordToolResult({ status: 'completed', name: 'read', output: 'ok' })).toBeUndefined();

    const repeatedHits: number[] = [];
    for (let i = 1; i <= 105; i += 1) {
      const alert = tracker.recordToolResult({
        status: 'failed',
        name: 'bash',
        output: 'Permission denied'
      });
      if (alert) {
        expect(alert.failureKind).toBe('repeated_failure');
        repeatedHits.push(alert.consecutiveCount);
      }
    }
    expect(repeatedHits).toEqual([15, 40, 100]);
  });
});

describe('L1 RT-05: output plugin switches, XML closure protection & interaction origins', () => {
  it('merges global and session-level output plugin patches cleanly', () => {
    const merged = mergeSessionOutputPluginsPatch(
      { 'ask-user-question': true, 'rich-blocks': false },
      { 'ask-user-question': false, 'confirm-action': true, 'rich-blocks': null }
    );
    expect(merged).toEqual({
      'builtin:ask-user-question': false,
      'builtin:confirm-action': true
    });
  });

  it('preserves trailing <agentdock-ask-user-question> XML intact even when acpx_sync_guard triggers an unmanaged background notice', async () => {
    const xmlBlock = [
      '<agentdock-ask-user-question id="l1_q1" title="Next step">',
      '  <question id="q1" multi="false">',
      '    <prompt>Proceed with deployment?</prompt>',
      '    <option value="yes" recommended="true">Yes</option>',
      '    <option value="no">No</option>',
      '  </question>',
      '</agentdock-ask-user-question>'
    ].join('\n');

    const h = createL1RuntimeHarness({
      onSend: async ({ emit }) => {
        emit({
          type: 'tool_call',
          data: { id: 'bg-daemon', name: 'run_command', input: { CommandLine: 'npm run batch-job', IsDaemon: true }, status: 'running' }
        });
        emit({
          type: 'tool_result',
          data: { id: 'bg-daemon', name: 'run_command', output: 'Tool is running as a background task with task id: task-bg-1', status: 'completed' }
        });
        emit({
          type: 'text',
          data: { text: `Background batch started.\n\n${xmlBlock}` }
        });
        emit({ type: 'completed', data: { stopReason: 'end_turn' } });
      }
    });

    try {
      await h.init();
      const session = await h.runtime.start({ agentId: 'mock' });
      const task = await h.runtime.send(session.id, 'run the batch job');
      expect(task.status).toBe('completed');

      // Trailing XML block must remain parseable and unbroken (notice must NOT append after </agentdock-ask-user-question>)
      const extracted = extractTrailingAskUserQuestion(task.finalText ?? '');
      expect(extracted.spec?.id).toBe('l1_q1');
      expect(task.finalText?.trimEnd().endsWith('</agentdock-ask-user-question>')).toBe(true);

      // Interaction origin round-trip persisted on task record
      const answerTask = await h.runtime.dispatch(
        session.id,
        'Selected: yes',
        'queue',
        'Selected: yes',
        undefined,
        'ask-user-question-answer'
      );
      await h.waitForCondition(async () => (await h.runtime.getTasks(session.id)).find(t => t.id === answerTask.id)?.status === 'completed');
      const savedAnswer = (await h.runtime.getTasks(session.id)).find(t => t.id === answerTask.id);
      expect(savedAnswer?.origin).toBe('ask-user-question-answer');
    } finally {
      await h.cleanup();
    }
  });
});
