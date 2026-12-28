import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AcpIdleAsyncBridge, AcpxAdapter, type AcpIdleAsyncUpdateData, type NormalizedDriverEvent } from './index.js';

const dirs: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(dirs.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

async function waitFor(predicate: () => boolean, timeoutMs = 5_000, intervalMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe('AcpIdleAsyncBridge unit invariants', () => {
  it('strictly filters by activeAcpSessionId, ignores malformed/housekeeping frames, and never throws', () => {
    vi.useFakeTimers();
    const updates: AcpIdleAsyncUpdateData[] = [];
    const bridge = new AcpIdleAsyncBridge({
      debounceMs: 100,
      onUpdate: data => updates.push(data)
    });

    bridge.observeWireMessage('outbound', { jsonrpc: '2.0', id: 1, method: 'session/new', params: {} });
    bridge.observeWireMessage('inbound', { jsonrpc: '2.0', id: 1, result: { sessionId: 'sess-alpha' } });
    expect(bridge.getActiveSessionId()).toBe('sess-alpha');

    // 未 ready 时忽略
    bridge.observeWireMessage('inbound', {
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 'sess-alpha', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'startup noise' } } }
    });
    bridge.setReady(true);

    // 畸形载荷绝不抛异常
    expect(() => bridge.observeWireMessage('inbound', null)).not.toThrow();
    expect(() => bridge.observeWireMessage('inbound', 'raw')).not.toThrow();
    expect(() => bridge.observeWireMessage('inbound', { method: 'session/update', params: null })).not.toThrow();
    expect(() => bridge.observeWireMessage('inbound', { method: 'session/update', params: { sessionId: 'sess-alpha', update: null } })).not.toThrow();

    // 异会话严格隔离
    bridge.observeWireMessage('inbound', {
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 'sess-beta', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'wrong session' } } }
    });

    // 内务事件一律忽略
    for (const kind of ['usage_update', 'available_commands_update', 'current_mode_update', 'config_option_update', 'session_info_update', 'plan', 'compaction_update', 'compaction_summary_chunk', 'user_message_chunk']) {
      bridge.observeWireMessage('inbound', {
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: 'sess-alpha', update: { sessionUpdate: kind, content: { type: 'text', text: 'ignored' } } }
      });
    }

    // 回合内（inTurn === true）严格忽略，不与 sendTurn 双发
    bridge.setInTurn(true);
    bridge.observeWireMessage('inbound', {
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 'sess-alpha', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'in-turn chunk' } } }
    });
    bridge.setInTurn(false);

    vi.advanceTimersByTime(2_000);
    expect(updates).toHaveLength(0);
    bridge.dispose();
  });

  it('coalesces chunked text + failed tool + thought extension and redacts sensitive tokens', () => {
    vi.useFakeTimers();
    const updates: AcpIdleAsyncUpdateData[] = [];
    const bridge = new AcpIdleAsyncBridge({
      debounceMs: 500,
      onUpdate: data => updates.push(data)
    });
    bridge.setActiveSessionId('sess-redaction');
    bridge.setReady(true);

    bridge.observeWireMessage('inbound', {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-redaction',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'bg-1',
          title: '部署脚本',
          status: 'in_progress'
        }
      }
    });
    // 仅运行中工具尚未到达终态，500ms 后不提前触发
    vi.advanceTimersByTime(500);
    expect(updates).toHaveLength(0);

    // 收到工具失败 + 紧随其后的报错正文分片（含敏感 token）
    bridge.observeWireMessage('inbound', {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-redaction',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'bg-1',
          title: '部署脚本',
          status: 'failed',
          content: [{ type: 'content', content: { type: 'text', text: 'Authorization: Bearer sk-secret-token-1234567890 failed with exit code 1' } }]
        }
      }
    });
    bridge.observeWireMessage('inbound', {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-redaction',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '后台部署任务失败，' } }
      }
    });
    bridge.observeWireMessage('inbound', {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-redaction',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'token=ghp_1234567890abcdef1234 鉴权被拒。' } }
      }
    });

    // 失败终态短聚拢窗口（<=250ms）即刻合并冲刷为 1 条
    vi.advanceTimersByTime(260);
    expect(updates).toHaveLength(1);
    const item = updates[0]!;
    expect(item.outcome).toBe('failed');
    expect(item.reason).toBe('terminal');
    expect(item.acpSessionId).toBe('sess-redaction');
    expect(item.text).toContain('后台部署任务失败');
    expect(item.text).not.toContain('ghp_1234567890abcdef1234');
    expect(item.text).toContain('[REDACTED]');
    expect(item.tools).toHaveLength(1);
    expect(item.tools[0]!.status).toBe('failed');
    expect(item.tools[0]!.output).not.toContain('sk-secret-token-1234567890');
    expect(item.tools[0]!.output).toContain('[REDACTED]');
    bridge.dispose();
  });

  it('flushes synchronously on new_turn / stop without duplicating or leaking timers', () => {
    vi.useFakeTimers();
    const updates: AcpIdleAsyncUpdateData[] = [];
    const bridge = new AcpIdleAsyncBridge({
      debounceMs: 1_500,
      onUpdate: data => updates.push(data)
    });
    bridge.setActiveSessionId('sess-flush');
    bridge.setReady(true);

    bridge.observeWireMessage('inbound', {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-flush',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '后台构建已完成。' } }
      }
    });
    expect(bridge.hasPending()).toBe(true);
    bridge.flush('new_turn');
    expect(bridge.hasPending()).toBe(false);
    expect(updates).toHaveLength(1);
    expect(updates[0]!.reason).toBe('new_turn');
    expect(updates[0]!.outcome).toBe('completed');

    // 推进定时器和再次 flush 均不得重复派发
    vi.advanceTimersByTime(20_000);
    bridge.flush('stop');
    expect(updates).toHaveLength(1);
    bridge.dispose();
  });

  it('ignores idle CLI Warning/diagnostic chunks (single, multi-chunk, and mixed with real async updates) without dropping real notices (#209)', () => {
    vi.useFakeTimers();
    const updates: AcpIdleAsyncUpdateData[] = [];
    const bridge = new AcpIdleAsyncBridge({
      debounceMs: 200,
      onUpdate: data => updates.push(data)
    });
    bridge.setActiveSessionId('sess-warn');
    bridge.setReady(true);

    const pushText = (text: string) => {
      bridge.observeWireMessage('inbound', {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'sess-warn',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }
        }
      });
    };

    // 1. 完整单条 Warning / 同类 CLI 诊断前缀：立即可丢弃，不进入待发送缓冲也不触发通知
    for (const diagnostic of [
      'Warning: clamping SessionEnd hook timeout to 3s in /Users/codeax/.codex/hooks.json',
      '  WARNING: Skill descriptions were shortened to fit context budget',
      '⚠ Warning: deprecated config option',
      '[WARN] hook output truncated',
      '(node:12345) [DEP0040] DeprecationWarning: punycode is deprecated\n(Use `node --trace-deprecation ...` to show where the warning was created)'
    ]) {
      pushText(diagnostic);
      expect(bridge.hasPending()).toBe(false);
    }
    vi.advanceTimersByTime(1_000);
    expect(updates).toHaveLength(0);

    // 2. 分片到达的 Warning（前缀与正文拆分、甚至单词内拆分）：聚拢后同样被剥离，绝不误发后台通知
    pushText('Warning: ');
    pushText('clamping SessionEnd hook timeout to 3s');
    expect(bridge.hasPending()).toBe(false);
    vi.advanceTimersByTime(500);
    expect(updates).toHaveLength(0);

    pushText('Warn');
    pushText('ing: another split diagnostic');
    expect(bridge.hasPending()).toBe(false);
    bridge.flush('new_turn');
    expect(updates).toHaveLength(0);

    // 3. 空闲 Warning 紧接着合法后台任务通知：诊断行被滤掉，真实异步消息完好送达
    pushText('Warning: clamping SessionEnd hook timeout to 3s in /Users/codeax/.codex/hooks.json');
    pushText('后台构建已完成，产物已生成。');
    expect(bridge.hasPending()).toBe(true);
    vi.advanceTimersByTime(300);
    expect(updates).toHaveLength(1);
    expect(updates[0]!.outcome).toBe('completed');
    expect(updates[0]!.text).toBe('后台构建已完成，产物已生成。');

    // 4. 同一空闲窗口里同时有工具失败与 Warning 诊断：工具失败完整保留，诊断文本不污染正文
    bridge.observeWireMessage('inbound', {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-warn',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'bg-warn-1',
          title: '索引构建',
          status: 'failed',
          content: [{ type: 'content', content: { type: 'text', text: 'exit code 1' } }]
        }
      }
    });
    pushText('Warning: clamping SessionEnd hook timeout to 3s');
    vi.advanceTimersByTime(300);
    expect(updates).toHaveLength(2);
    expect(updates[1]!.outcome).toBe('failed');
    expect(updates[1]!.text).toBe('');
    expect(updates[1]!.tools).toHaveLength(1);

    // 5. 合法后台通知在正文中提及 Warning:（非行首）必须完整保留
    pushText('后台构建已完成（含 1 条 Warning: unused var）');
    vi.advanceTimersByTime(300);
    expect(updates).toHaveLength(3);
    expect(updates[2]!.text).toBe('后台构建已完成（含 1 条 Warning: unused var）');

    bridge.dispose();
  });
});

describe('AcpxAdapter onAcpMessage E2E with real acpx@0.27.4 + Mock ACP Agent', () => {
  async function createAsyncMockFixture(cwd: string): Promise<{ fixture: string; triggerPath: string }> {
    const fixture = join(cwd, 'async-mock-agent.mjs');
    const triggerPath = join(cwd, 'idle-trigger.json');
    await writeFile(
      fixture,
      `import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import readline from 'node:readline';
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
const triggerPath = ${JSON.stringify(triggerPath)};
let activeSessionId = 'acp-bg-session-1';
const timers = [];

// 轮询触发文件：测试在回合彻底结束、进入真实空闲态后写入触发指令，避免与 acpx checkpoint 磁盘落盘竞态。
const poller = setInterval(() => {
  if (!existsSync(triggerPath)) return;
  let cmd;
  try {
    cmd = JSON.parse(readFileSync(triggerPath, 'utf8'));
    unlinkSync(triggerPath);
  } catch {
    return;
  }
  const sid = activeSessionId;
  if (cmd.kind === 'failure') {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'foreign-session-999',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '来自其他会话的噪音，必须被忽略' } }
      }
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: { sessionUpdate: 'usage_update', used: 120, size: 1000 }
      }
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'bg-job-42',
          title: '云端视频渲染',
          status: 'failed',
          content: [{ type: 'content', content: { type: 'text', text: 'GPU OOM (Authorization: Bearer sk-live-secret999999)' } }]
        }
      }
    });
    timers.push(setTimeout(() => {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '后台渲染任务失败：' } }
        }
      });
    }, 20));
    timers.push(setTimeout(() => {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '显存不足，已自动中止。' } }
        }
      });
    }, 45));
  } else if (cmd.kind === 'complete') {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '后台构建已完成，产物已生成。' } }
      }
    });
  } else if (cmd.kind === 'warning') {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Warning: clamping SessionEnd hook timeout to 3s in /Users/test/.codex/hooks.json' } }
      }
    });
  }
}, 15);
poller.unref?.();

readline.createInterface({ input: process.stdin }).on('line', line => {
  if (!line.trim()) return;
  const { id, method, params = {} } = JSON.parse(line);
  if (method === 'initialize') {
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params.protocolVersion,
        agentCapabilities: { loadSession: true },
        authMethods: []
      }
    });
  }
  if (method === 'session/new' || method === 'session/load') {
    activeSessionId = params.sessionId || activeSessionId;
    return send({ jsonrpc: '2.0', id, result: { sessionId: activeSessionId } });
  }
  if (method === 'session/prompt') {
    const text = params.prompt?.[0]?.text || '';
    const sid = params.sessionId || activeSessionId;
    activeSessionId = sid;

    // 正常回合内输出：绝不应通过 onAcpMessage 重复派发为 idle_async_update
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '收到指令：' + text } }
      }
    });
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  }
});
process.on('SIGTERM', () => { clearInterval(poller); for (const t of timers) clearTimeout(t); process.exit(0); });
`
    );
    return { fixture, triggerPath };
  }

  it('captures idle failure chunks without duplicating in-turn output and isolates foreign sessionIds', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-idle-async-e2e-'));
    dirs.push(cwd);
    const { fixture, triggerPath } = await createAsyncMockFixture(cwd);

    const events: NormalizedDriverEvent[] = [];
    const adapter = new AcpxAdapter(
      {
        id: 'antigravity-mock',
        name: 'Antigravity Mock',
        command: process.execPath,
        args: [fixture],
        protocol: 'acp',
        cwd,
        env: {},
        permissionMode: 'full-trust',
        timeout: 15,
        capabilities: { pause: false, resume: true },
        builtin: false
      },
      {
        sessionKey: 'idle-async-e2e-1',
        idleUpdateDebounceMs: 120,
        onEvent: event => events.push(event)
      }
    );

    try {
      await adapter.start();
      await adapter.send('normal-turn-only');

      // 等待超过防抖窗口确认普通回合内输出绝不被 onAcpMessage 双发
      await new Promise(resolve => setTimeout(resolve, 250));
      expect(events.filter(e => e.type === 'text').map(e => e.data.text)).toEqual(['收到指令：normal-turn-only']);
      expect(events.filter(e => e.type === 'idle_async_update')).toHaveLength(0);

      // 回合完全进入空闲态后，触发底层 ACP Agent 推送后台失败通知
      await writeFile(triggerPath, JSON.stringify({ kind: 'failure' }));
      await waitFor(() => events.some(e => e.type === 'idle_async_update'), 4_000);
      await new Promise(resolve => setTimeout(resolve, 250));

      const asyncEvents = events.filter(e => e.type === 'idle_async_update');
      expect(asyncEvents).toHaveLength(1);
      const payload = asyncEvents[0]!.data as AcpIdleAsyncUpdateData;
      expect(payload.acpSessionId).toBe('acp-bg-session-1');
      expect(payload.outcome).toBe('failed');
      expect(payload.text).toBe('后台渲染任务失败：显存不足，已自动中止。');
      expect(payload.text).not.toContain('来自其他会话的噪音');
      expect(payload.tools).toHaveLength(1);
      expect(payload.tools[0]).toMatchObject({
        id: 'bg-job-42',
        name: '云端视频渲染',
        status: 'failed'
      });
      expect(payload.tools[0]!.output).toContain('[REDACTED]');
      expect(payload.tools[0]!.output).not.toContain('sk-live-secret999999');
    } finally {
      await adapter.stop({ discardSession: true });
    }
  });

  it('flushes buffered idle updates race-free when a new turn starts or stop() is called', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-idle-async-flush-'));
    dirs.push(cwd);
    const { fixture, triggerPath } = await createAsyncMockFixture(cwd);

    const events: NormalizedDriverEvent[] = [];
    const adapter = new AcpxAdapter(
      {
        id: 'antigravity-mock',
        name: 'Antigravity Mock',
        command: process.execPath,
        args: [fixture],
        protocol: 'acp',
        cwd,
        env: {},
        permissionMode: 'full-trust',
        timeout: 15,
        capabilities: { pause: false, resume: true },
        builtin: false
      },
      {
        sessionKey: 'idle-async-flush-1',
        // 使用较长防抖窗口，刻意在缓冲期内发起新回合与停机
        idleUpdateDebounceMs: 5_000,
        onEvent: event => events.push(event)
      }
    );

    try {
      await adapter.start();
      await adapter.send('start-bg');
      // 空闲态触发后台完成推送，待其被 mock 读走并进入适配器缓冲区（防抖 5000ms，尚未冲刷）
      await writeFile(triggerPath, JSON.stringify({ kind: 'complete' }));
      await new Promise(resolve => setTimeout(resolve, 150));
      expect(events.filter(e => e.type === 'idle_async_update')).toHaveLength(0);

      // 缓冲期内发起新回合：必须先同步冲刷，且排在新回合正文之前
      await adapter.send('follow-up-turn');
      const asyncIdx = events.findIndex(e => e.type === 'idle_async_update');
      const followUpIdx = events.findIndex(e => e.type === 'text' && e.data?.text === '收到指令：follow-up-turn');
      expect(asyncIdx).toBeGreaterThan(-1);
      expect(followUpIdx).toBeGreaterThan(asyncIdx);
      expect((events[asyncIdx]!.data as AcpIdleAsyncUpdateData).reason).toBe('new_turn');
      expect((events[asyncIdx]!.data as AcpIdleAsyncUpdateData).outcome).toBe('completed');

      // 再次在空闲态触发异步完成，并在缓冲期内直接 stop()：必须无丢无重地同步冲刷
      await writeFile(triggerPath, JSON.stringify({ kind: 'complete' }));
      await new Promise(resolve => setTimeout(resolve, 150));
      expect(events.filter(e => e.type === 'idle_async_update')).toHaveLength(1);
      await adapter.stop({ discardSession: true });

      const allAsync = events.filter(e => e.type === 'idle_async_update');
      expect(allAsync).toHaveLength(2);
      expect((allAsync[1]!.data as AcpIdleAsyncUpdateData).reason).toBe('stop');
      expect((allAsync[1]!.data as AcpIdleAsyncUpdateData).text).toContain('后台构建已完成');

      // 停机后再次调用 stop 幂等且不重复触发
      await adapter.stop();
      expect(events.filter(e => e.type === 'idle_async_update')).toHaveLength(2);
    } finally {
      await adapter.stop({ discardSession: true }).catch(() => undefined);
    }
  });

  it('does not emit idle_async_update when Codex-like ACP agent sends Warning: diagnostic text while idle (#209)', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-idle-warning-e2e-'));
    dirs.push(cwd);
    const { fixture, triggerPath } = await createAsyncMockFixture(cwd);

    const events: NormalizedDriverEvent[] = [];
    const adapter = new AcpxAdapter(
      {
        id: 'codex-mock',
        name: 'Codex Mock',
        command: process.execPath,
        args: [fixture],
        protocol: 'acp',
        cwd,
        env: {},
        permissionMode: 'full-trust',
        timeout: 15,
        capabilities: { pause: false, resume: true },
        builtin: false
      },
      {
        sessionKey: 'idle-warning-e2e-1',
        idleUpdateDebounceMs: 100,
        onEvent: event => events.push(event)
      }
    );

    try {
      await adapter.start();
      await adapter.send('first-turn');

      // 空闲就绪态收到 hook Warning: 诊断文本 -> 绝不应产出 idle_async_update
      await writeFile(triggerPath, JSON.stringify({ kind: 'warning' }));
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(events.filter(e => e.type === 'idle_async_update')).toHaveLength(0);

      // 紧接着发起新一轮：flush('new_turn') 同样不产出伪后台通知，且正常回复完好
      await adapter.send('second-turn');
      expect(events.filter(e => e.type === 'idle_async_update')).toHaveLength(0);
      expect(events.filter(e => e.type === 'text').map(e => e.data.text)).toEqual([
        '收到指令：first-turn',
        '收到指令：second-turn'
      ]);
    } finally {
      await adapter.stop({ discardSession: true }).catch(() => undefined);
    }
  });
});
