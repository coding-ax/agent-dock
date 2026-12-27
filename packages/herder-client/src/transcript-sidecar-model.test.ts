import { describe, expect, it } from 'vitest';
import {
  antigravityTranscriptAdapter,
  claudeCodeTranscriptAdapter,
  codexTranscriptAdapter,
  copilotTranscriptAdapter,
  createTranscriptParseState,
  droidTranscriptAdapter,
  grokTranscriptAdapter,
  kimiTranscriptAdapter,
  ompTranscriptAdapter,
  qwenTranscriptAdapter
} from './transcript-sidecar.js';

describe('herder transcript sidecar 模型透传', () => {
  it('Antigravity / Claude / Codex / OMP / Qwen / Copilot / Grok / Kimi / Droid 均随 turn_usage 透传真实 model', () => {
    const agyEvents = antigravityTranscriptAdapter.parseLine(
      JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 3, model: 'gemini-4-hydrogen-medium', input_tokens: 100, output_tokens: 40 }),
      createTranscriptParseState()
    );
    expect(agyEvents.find(e => e.type === 'turn_usage')?.data.model).toBe('gemini-4-hydrogen-medium');

    const claudeEvents = claudeCodeTranscriptAdapter.parseLine(
      JSON.stringify({ type: 'assistant', uuid: 'u1', message: { id: 'm1', model: 'workbuddy/deepseek-v4.1-flash', content: [], usage: { input_tokens: 50, output_tokens: 20 } } }),
      createTranscriptParseState()
    );
    expect(claudeEvents.find(e => e.type === 'turn_usage')?.data.model).toBe('workbuddy/deepseek-v4.1-flash');

    const codexState = createTranscriptParseState();
    codexTranscriptAdapter.parseLine(
      JSON.stringify({ type: 'turn_context', payload: { model: 'workbuddy/deepseek-v4.1-flash' } }),
      codexState
    );
    const codexEvents = codexTranscriptAdapter.parseLine(
      JSON.stringify({ type: 'token_usage_record', payload: { response_id: 'r1', turn_token_usage: { input_tokens: 500, output_tokens: 100, total_tokens: 600 } } }),
      codexState
    );
    expect(codexEvents.find(e => e.type === 'turn_usage')?.data.model).toBe('workbuddy/deepseek-v4.1-flash');

    const ompState = createTranscriptParseState();
    ompTranscriptAdapter.parseLine(
      JSON.stringify({ type: 'model_change', provider: 'magpie', modelId: 'trae-cn/Kuka-T-max' }),
      ompState
    );
    const ompEvents = ompTranscriptAdapter.parseLine(
      JSON.stringify({ type: 'message', id: 'p1', message: { role: 'assistant', content: [], usage: { input: 100, output: 20, totalTokens: 120 } } }),
      ompState
    );
    expect(ompEvents.find(e => e.type === 'turn_usage')?.data.model).toBe('magpie/trae-cn/Kuka-T-max');

    const qwenEvents = qwenTranscriptAdapter.parseLine(
      JSON.stringify({ type: 'assistant', uuid: 'q1', model: 'qwen-3-coder', message: { parts: [] }, usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 25, totalTokenCount: 125 } }),
      createTranscriptParseState()
    );
    expect(qwenEvents.find(e => e.type === 'turn_usage')?.data.model).toBe('qwen-3-coder');

    const copilotEvents = copilotTranscriptAdapter.parseLine(
      JSON.stringify({ id: 'c1', type: 'assistant.usage', data: { model: 'gpt-5-2', inputTokens: 80, outputTokens: 20 } }),
      createTranscriptParseState()
    );
    expect(copilotEvents.find(e => e.type === 'turn_usage')?.data.model).toBe('gpt-5-2');

    const grokEvents = grokTranscriptAdapter.parseLine(
      JSON.stringify({ timestamp: 1, params: { update: { sessionUpdate: 'turn_completed', prompt_id: 'g1', model: 'grok-4', usage: { inputTokens: 100, outputTokens: 30, totalTokens: 130 } } } }),
      createTranscriptParseState()
    );
    expect(grokEvents.find(e => e.type === 'turn_usage')?.data.model).toBe('grok-4');

    const kimiEvents = kimiTranscriptAdapter.parseLine(
      JSON.stringify({ type: 'context.append_message', time: 1, message: { role: 'assistant', content: [], attributes: { messageId: 'k1', model: 'kimi-k2.5', usage: { inputOther: 80, output: 20 } } } }),
      createTranscriptParseState()
    );
    expect(kimiEvents.find(e => e.type === 'turn_usage')?.data.model).toBe('kimi-k2.5');

    const droidEvents = droidTranscriptAdapter.parseLine(
      JSON.stringify({ type: 'message', id: 'd1', message: { role: 'assistant', model: 'claude-opus-5-5', content: [], usage: { input_tokens: 90, output_tokens: 15 } } }),
      createTranscriptParseState()
    );
    expect(droidEvents.find(e => e.type === 'turn_usage')?.data.model).toBe('claude-opus-5-5');
  });
});
