import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createRuntimeStore } from 'acpx/runtime';
import { agentConfigSchema } from '@agent-dock/agent-dock-shared';
import {
  AcpxAdapter,
  TurnTimingTracker,
  buildAcpxSessionOptions,
  findFastModeConfigOption,
  normalizeAcpxEvent,
  normalizeAcpxUsageEntry,
  normalizeFastModeConfigValue,
  parseFastModeOptionValue,
  renderAgentCommand,
  resolveFastModeTargetValue,
  resolveTurnTimeouts
} from './index.js';

const dirs: string[] = [];
afterEach(async () => Promise.all(dirs.splice(0).map(path => rm(path, { recursive: true, force: true }))));

function agentConfig() {
  return { id: 'mock', name: 'Mock', command: process.execPath, args: [], protocol: 'acp' as const, env: {}, permissionMode: 'ask' as const, timeout: 10, capabilities: { pause: false, resume: true }, builtin: false };
}

describe('turn idle timeouts', () => {
  it('caps the tool-call window at 30 minutes for the shared default timeout of 600s', () => {
    const { idle, toolCall } = resolveTurnTimeouts(600);
    expect(idle).toBe(600_000);
    expect(toolCall).toBe(30 * 60_000);
    expect(toolCall).not.toBe(600_000 * 30);
  });

  it('never scales the stuck-tool window up as the configured timeout shrinks', () => {
    const short = resolveTurnTimeouts(60);
    const long = resolveTurnTimeouts(600);
    expect(short.idle).toBeLessThan(long.idle);
    expect(short.toolCall).toBeLessThanOrEqual(long.toolCall);
    expect(short.toolCall).toBe(30 * 60_000);
  });

  it('lets an idle timeout longer than 30 minutes win', () => {
    const { idle, toolCall } = resolveTurnTimeouts(45 * 60);
    expect(idle).toBe(45 * 60_000);
    expect(toolCall).toBe(45 * 60_000);
  });
});

describe('acpx ACP boundary (core normalization & smoke)', () => {
  it('initializes a custom Mock ACP agent and streams normalized events', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-acp-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs');
    const events: any[] = [];
    const adapter = new AcpxAdapter({ id: 'mock', name: 'Mock ACP', command: process.execPath, args: [fixture], protocol: 'acp', cwd, env: {}, permissionMode: 'deny-all', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false }, { onEvent: e => events.push(e) });
    await adapter.start();
    await adapter.send('hello');
    expect(events.some(e => e.type === 'thinking')).toBe(true);
    expect(events.some(e => e.type === 'tool_call' && e.data.id === 'mock-tool-1')).toBe(true);
    expect(events.some(e => e.type === 'tool_result' && e.data.id === 'mock-tool-1')).toBe(true);
    expect(events.some(e => e.type === 'text' && e.data.text.includes('Mock reply'))).toBe(true);
    await adapter.stop();
  });

  it('safely renders configurable custom agent argv', () => {
    const command = renderAgentCommand({ id: 'trae', name: 'Trae', command: '/path/with space/trae', args: ['--acp', "it's-safe"], protocol: 'acp', env: {}, permissionMode: 'ask', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false });
    expect(command).toContain("'/path/with space/trae'");
    expect(command).toContain("'it'\\''s-safe'");
  });

  it('passes the selected model into ACP session creation options', () => {
    expect(buildAcpxSessionOptions({ ...agentConfig(), model: 'model-selected-in-web' })).toMatchObject({ model: 'model-selected-in-web' });
  });

  it('normalizes raw ACP session/update envelopes', () => {
    expect(normalizeAcpxEvent({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Trae says hi' } } } })).toMatchObject({ type: 'text', data: { text: 'Trae says hi' } });
    const statuslessUpdate = normalizeAcpxEvent({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', title: 'pwd' } } });
    expect(statuslessUpdate).toMatchObject({ type: 'tool_call', data: { id: 'tool-1', name: 'pwd' } });
    expect(statuslessUpdate?.data).not.toHaveProperty('status');
    expect(normalizeAcpxEvent({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'tool_call', toolCallId: 'tool-read', title: 'File packages/agent-runtime/src/index.ts', kind: 'read', rawInput: { Path: 'packages/agent-runtime/src/index.ts' } } } })).toMatchObject({ type: 'tool_call', data: { id: 'tool-read', name: 'File packages/agent-runtime/src/index.ts', kind: 'read', status: 'running' } });
    expect(normalizeAcpxEvent({ type: 'tool_call', tag: 'tool_call', toolCallId: 'tool-edit', title: 'Edit app.ts', kind: 'edit', status: 'in_progress' })).toMatchObject({ type: 'tool_call', data: { id: 'tool-edit', name: 'Edit app.ts', kind: 'edit', status: 'running' } });
    expect(normalizeAcpxEvent({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', status: 'completed' } } })).toMatchObject({ type: 'tool_result', data: { id: 'tool-1', status: 'completed' } });
    expect(normalizeAcpxEvent({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'tool_call_update', toolCallId: 'tool-2', status: 'cancelled' } } })).toMatchObject({ type: 'tool_result', data: { id: 'tool-2', status: 'failed' } });
    expect(normalizeAcpxEvent({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'tool_call_update', toolCallId: 'tool-3', status: 'error' } } })).toMatchObject({ type: 'tool_result', data: { id: 'tool-3', status: 'failed' } });
    expect(normalizeAcpxEvent({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'tool_call_update', toolCallId: 'tool-4', status: 'done' } } })).toMatchObject({ type: 'tool_result', data: { id: 'tool-4', status: 'completed' } });
    expect(normalizeAcpxEvent({ jsonrpc: '2.0', method: 'session/update', params: { update: {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tool-codex',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'stdout line 1\nstdout line 2' } }]
    } } })).toMatchObject({ type: 'tool_result', data: { id: 'tool-codex', output: 'stdout line 1\nstdout line 2', status: 'completed' } });
    expect(normalizeAcpxEvent({ jsonrpc: '2.0', method: 'session/update', params: { update: {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tool-codex-multi',
      status: 'completed',
      content: [
        { type: 'content', content: { type: 'text', text: 'first' } },
        { type: 'content', content: { type: 'text', text: 'second' } }
      ]
    } } })).toMatchObject({ type: 'tool_result', data: { id: 'tool-codex-multi', output: 'first\nsecond' } });
    expect(normalizeAcpxEvent({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'tool_call_update', toolCallId: 'tool-raw', status: 'completed', rawOutput: 'raw output' } } })).toMatchObject({ type: 'tool_result', data: { id: 'tool-raw', output: 'raw output' } });
    expect(normalizeAcpxEvent({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '' } } } })).toBeUndefined();
    expect(normalizeAcpxEvent({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '   \n\t  ' } } } })).toBeUndefined();
    expect(normalizeAcpxEvent({ type: 'text_delta', stream: 'thought', text: '  \n ' })).toBeUndefined();
    expect(normalizeAcpxEvent({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '分析源码' } } } })).toEqual({ type: 'thinking', data: { text: '分析源码' } });
    expect(normalizeAcpxEvent({ type: 'status', tag: 'usage_update', used: 1200, size: 200000, breakdown: { totalTokens: 1300 } })).toEqual({ type: 'status', data: { state: 'usage', used: 1200, size: 200000, breakdown: { totalTokens: 1300 }, cost: undefined } });
    expect(normalizeAcpxEvent({ type: 'status', tag: 'available_commands_update', availableCommands: [{ name: 'compact' }] })).toEqual({ type: 'status', data: { state: 'commands', availableCommands: [{ name: 'compact' }] } });
  });

  it('maps context-compaction banners to status events instead of agent messages', () => {
    const chunk = (text: string) => ({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
    expect(normalizeAcpxEvent(chunk('Compacting...'))).toEqual({ type: 'status', data: { state: 'compaction', phase: 'start' } });
    expect(normalizeAcpxEvent(chunk('\n\nCompacting completed.'))).toEqual({ type: 'status', data: { state: 'compaction', phase: 'completed' } });
    expect(normalizeAcpxEvent(chunk('\n\nCompacting failed: context window exceeded'))).toEqual({ type: 'status', data: { state: 'compaction', phase: 'failed', detail: 'context window exceeded' } });
    expect(normalizeAcpxEvent(chunk('Compacting failed: upstream 503'))).toEqual({ type: 'status', data: { state: 'compaction', phase: 'failed', detail: 'upstream 503' } });
    expect(normalizeAcpxEvent({ type: 'text_delta', stream: 'output', text: '\n\nCompacting failed: token limit' })).toEqual({
      type: 'status', data: { state: 'compaction', phase: 'failed', detail: 'token limit' }
    });
    expect(normalizeAcpxEvent(chunk('Compacting the workspace is done.'))).toMatchObject({ type: 'text', data: { text: 'Compacting the workspace is done.' } });
    expect(normalizeAcpxEvent(chunk('Compacting failed jobs succeeded.'))).toMatchObject({ type: 'text', data: { text: 'Compacting failed jobs succeeded.' } });
  });

  it('maps structured codex compaction updates and skips summary chunks', () => {
    const update = (sessionUpdate: string, fields: Record<string, unknown>) => ({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate, ...fields } } });
    expect(normalizeAcpxEvent(update('compaction_update', { compactionId: 'cmp_1', status: 'in_progress' })))
      .toEqual({ type: 'status', data: { state: 'compaction', phase: 'start', compactionId: 'cmp_1' } });
    expect(normalizeAcpxEvent(update('compaction_update', { compactionId: 'cmp_1', status: 'completed' })))
      .toEqual({ type: 'status', data: { state: 'compaction', phase: 'completed', compactionId: 'cmp_1' } });
    expect(normalizeAcpxEvent(update('compaction_update', { compactionId: 'cmp_2', status: 'failed', error: 'context window exceeded' })))
      .toEqual({ type: 'status', data: { state: 'compaction', phase: 'failed', compactionId: 'cmp_2', detail: 'context window exceeded' } });
    expect(normalizeAcpxEvent(update('compaction_update', { compactionId: 'cmp_3', status: 'failed', error: { message: 'structured compaction error' } })))
      .toEqual({ type: 'status', data: { state: 'compaction', phase: 'failed', compactionId: 'cmp_3', detail: 'structured compaction error' } });
    expect(normalizeAcpxEvent(update('compaction_summary_chunk', { compactionId: 'cmp_1', content: { text: 'summary' } })))
      .toEqual({ type: 'status', data: { state: 'compaction', phase: 'summary', compactionId: 'cmp_1' } });
  });

  it('maps cursor-agent stream errors to status instead of assistant text', () => {
    const chunk = (text: string) => ({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
    expect(normalizeAcpxEvent(chunk('\n\nError: RetriableError: WritableIterable is closed'))).toEqual({
      type: 'status', data: { state: 'agent_stream_error', detail: 'Error: RetriableError: WritableIterable is closed' }
    });
    expect(normalizeAcpxEvent({ type: 'text_delta', stream: 'output', text: '\n\nError: RetriableError: WritableIterable is closed' })).toEqual({
      type: 'status', data: { state: 'agent_stream_error', detail: 'Error: RetriableError: WritableIterable is closed' }
    });
    expect(normalizeAcpxEvent(chunk('Error: T: WritableIterable is closed'))).toMatchObject({ type: 'status', data: { state: 'agent_stream_error' } });
    expect(normalizeAcpxEvent(chunk('排查一下 Error: RetriableError: WritableIterable is closed'))).toMatchObject({
      type: 'text', data: { text: '排查一下 Error: RetriableError: WritableIterable is closed' }
    });
  });
});

describe('会话名采集', () => {
  const bootAdapter = async (sessionKey: string, title?: string) => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-session-title-')); dirs.push(cwd);
    const events: any[] = [];
    const adapter = new AcpxAdapter(
      { id: 'mock', name: 'Mock', command: process.execPath, args: [resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs')], protocol: 'acp', cwd, env: title ? { mock_acp_session_title: title } : {}, permissionMode: 'deny-all', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false },
      { sessionKey, onEvent: event => events.push(event) }
    );
    return { adapter, cwd, events, titles: () => events.filter(event => event.type === 'session_title').map(event => event.data.title) };
  };

  it('轮次结束后把 acpx 记录里的标题上报出去', async () => {
    const { adapter, titles } = await bootAdapter('title-report', '清理磁盘');
    await adapter.start();
    await adapter.send('清理下电脑磁盘空间');
    expect(titles()).toEqual(['清理磁盘']);
    await adapter.stop();
  });

  it('标题没变不重复上报（Agent 每轮都可能重发同一个名字）', async () => {
    const { adapter, titles } = await bootAdapter('title-dedupe', '同一个名字');
    await adapter.start();
    await adapter.send('第一轮');
    await adapter.send('第二轮');
    expect(titles()).toEqual(['同一个名字']);
    await adapter.stop();
  });

  it('开始一轮前就有的标题在 start() 阶段回填', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-session-title-backfill-')); dirs.push(cwd);
    const config = { id: 'mock', name: 'Mock', command: process.execPath, args: [resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs')], protocol: 'acp' as const, cwd, env: {}, permissionMode: 'deny-all' as const, timeout: 10, capabilities: { pause: false, resume: true }, builtin: false };
    const first = new AcpxAdapter(config, { sessionKey: 'title-backfill', onEvent() {} });
    await first.start(); await first.stop();
    const store = createRuntimeStore({ stateDir: join(cwd, '.agentdock', 'acpx') });
    const record = (await store.load('title-backfill'))!;
    record.title = '老会话的名字';
    await store.save(record);

    const events: any[] = [];
    const second = new AcpxAdapter(config, { sessionKey: 'title-backfill', onEvent: event => events.push(event) });
    await second.start();
    expect(events.filter(event => event.type === 'session_title').map(event => event.data.title)).toEqual(['老会话的名字']);
    await second.stop();
  });

  it('Agent 没给标题时一条都不上报', async () => {
    const { adapter, titles } = await bootAdapter('title-absent');
    await adapter.start();
    await adapter.send('随便聊聊');
    expect(titles()).toEqual([]);
    await adapter.stop();
  });

  it('Issue #146：session_info_update.title 为协议/飞书信封原文时不向上层派发 session_title', async () => {
    const { adapter, titles } = await bootAdapter('title-polluted', '[AgentDock 用户询问卡片协议] 【强制规则】只要本轮需要向用户提问…');
    await adapter.start();
    await adapter.send('[AgentDock 用户询问卡片协议]\n规则\n\n修复登录态');
    expect(titles()).toEqual([]);
    await adapter.stop();
  });
});

describe('TPS 计时与用量归一化', () => {
  it('output_tokens 已包含 thought_tokens 时不重复叠加（OpenAI / Gemini / Codex 标准）', () => {
    const normalized = normalizeAcpxUsageEntry({
      input_tokens: 2633,
      output_tokens: 533,
      cache_read_input_tokens: 310451,
      cache_creation_input_tokens: 0,
      thought_tokens: 267,
      total_tokens: 313617
    });
    expect(normalized.outputTokens).toBe(533);
    expect(normalized.thoughtTokens).toBe(267);
    expect(normalized.totalTokens).toBe(313617);
  });

  it('上游明确把 thought_tokens 算在 output_tokens 之外时自动合并', () => {
    const normalized = normalizeAcpxUsageEntry({
      input_tokens: 1000,
      output_tokens: 200,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      thought_tokens: 150,
      total_tokens: 1350
    });
    expect(normalized.outputTokens).toBe(350);
    expect(normalized.totalTokens).toBe(1350);
  });

  it('TurnTimingTracker 扣除工具执行与权限等待，但完整保留多步工具参数生成耗时', () => {
    const tracker = new TurnTimingTracker(1000);
    tracker.onEvent({ type: 'thinking', data: { text: '分析中' } }, 2000);
    tracker.onEvent({ type: 'tool_call', data: { id: 'tc1', status: 'running' } }, 4000);
    tracker.onEvent({ type: 'tool_result', data: { id: 'tc1', status: 'completed' } }, 9000);
    tracker.onEvent({ type: 'tool_call', data: { id: 'tc2', status: 'running' } }, 13000);
    tracker.onPermissionPending('tc2', 13000);
    tracker.onPermissionResolved('tc2', 15000);
    tracker.onEvent({ type: 'tool_result', data: { id: 'tc2', status: 'completed' } }, 16000);
    tracker.onEvent({ type: 'text', data: { text: '完成' } }, 17000);
    const result = tracker.finish(18500, 18500);
    expect(result.ttftMs).toBe(1000);
    expect(result.durationMs).toBe(17500);
    expect(result.generationMs).toBe(8500);
  });

  it('上游漏发 tool_result 时，后续新 text/thinking 能自愈恢复计时而不锁死', () => {
    const tracker = new TurnTimingTracker(0);
    tracker.onEvent({ type: 'tool_call', data: { id: 'orphan', status: 'running' } }, 1000);
    tracker.onEvent({ type: 'text', data: { text: '答案' } }, 3000);
    const result = tracker.finish(5000, 5000);
    expect(result.ttftMs).toBe(1000);
    expect(result.generationMs).toBe(2000);
  });
});

describe('Issue #160 Phase 1: acpx@0.27.4 & codex-acp>=2.16.0 compatibility (unit)', () => {
  it('normalizes acpx@0.27.4 structured event.compaction payloads for compaction_update and compaction_summary_chunk', () => {
    expect(normalizeAcpxEvent({
      type: 'status',
      text: 'compaction completed',
      tag: 'compaction_update',
      compaction: { compactionId: 'cmp_1', status: 'completed', summary: 'summarized' }
    })).toEqual({
      type: 'status',
      data: { state: 'compaction', phase: 'completed', compactionId: 'cmp_1' }
    });
    expect(normalizeAcpxEvent({
      type: 'status',
      text: 'compaction failed',
      tag: 'compaction_update',
      compaction: { compactionId: 'cmp_2', status: 'failed', error: 'context limit exceeded' }
    })).toEqual({
      type: 'status',
      data: { state: 'compaction', phase: 'failed', compactionId: 'cmp_2', detail: 'context limit exceeded' }
    });
    expect(normalizeAcpxEvent({
      type: 'status',
      text: 'compaction summary',
      tag: 'compaction_summary_chunk',
      compaction: { compactionId: 'cmp_1', summary: 'chunk' }
    })).toEqual({
      type: 'status',
      data: { state: 'compaction', phase: 'summary', compactionId: 'cmp_1' }
    });
  });

  it('maps codex-acp>=2.16.0 fast-mode ("fast"/"ultrafast"/"off") while staying backward compatible with legacy "on"', () => {
    const modernOpt = {
      id: 'fast-mode',
      type: 'select',
      currentValue: 'off',
      options: [{ value: 'off', name: 'Standard' }, { value: 'fast', name: 'Fast' }, { value: 'ultrafast', name: 'Ultrafast' }]
    };
    const legacyOpt = {
      id: 'fast-mode',
      type: 'select',
      currentValue: 'on',
      options: [{ value: 'off', name: 'Off' }, { value: 'on', name: 'On' }]
    };
    const minimalOpt = { id: 'fast-mode', type: 'select', currentValue: 'off' };

    expect(findFastModeConfigOption([modernOpt])).toBe(modernOpt);
    expect(resolveFastModeTargetValue(modernOpt, true)).toBe('fast');
    expect(resolveFastModeTargetValue(modernOpt, false)).toBe('off');
    expect(resolveFastModeTargetValue(legacyOpt, true)).toBe('on');
    expect(resolveFastModeTargetValue(minimalOpt, true)).toBe('fast');
    expect(parseFastModeOptionValue({ currentValue: 'fast' })).toBe(true);
    expect(parseFastModeOptionValue({ currentValue: 'ultrafast' })).toBe(true);
    expect(parseFastModeOptionValue({ currentValue: 'on' })).toBe(true);
    expect(parseFastModeOptionValue({ currentValue: 'off' })).toBe(false);
    expect(parseFastModeOptionValue({ currentValue: 'standard' })).toBe(false);

    expect(normalizeFastModeConfigValue('on', modernOpt)).toBe('fast');
    expect(normalizeFastModeConfigValue('on')).toBe('fast');
    expect(normalizeFastModeConfigValue('on', legacyOpt)).toBe('on');
    expect(normalizeFastModeConfigValue('fast', legacyOpt)).toBe('on');
    expect(normalizeFastModeConfigValue('ultrafast', modernOpt)).toBe('ultrafast');
    expect(normalizeFastModeConfigValue('off', modernOpt)).toBe('off');

    const baseAgent = { id: 'codex', name: 'Codex', command: 'codex' };
    expect(agentConfigSchema.parse({ ...baseAgent, fastMode: 'on' }).fastMode).toBe(true);
    expect(agentConfigSchema.parse({ ...baseAgent, fastMode: 'fast' }).fastMode).toBe(true);
    expect(agentConfigSchema.parse({ ...baseAgent, fastMode: 'off' }).fastMode).toBe(false);
    expect(agentConfigSchema.parse({ ...baseAgent, fastMode: true }).fastMode).toBe(true);
  });
});
