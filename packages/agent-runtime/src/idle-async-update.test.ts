import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import { AcpxAdapter, type NormalizedDriverEvent } from '@agent-dock/agent-dock-acp-client';
import { ACP_ASYNC_UPDATE_ORIGIN, ACP_IDLE_ASYNC_EVENT_SOURCE, type AgentConfig, type AgentEvent, type RuntimeTurnEvent } from '@agent-dock/agent-dock-shared';
import { AgentDockRuntime } from './index.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn().catch(() => undefined);
  }
});

async function waitFor(predicate: () => boolean, timeoutMs = 5_000, intervalMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe('AgentDockRuntime idle ACP async notification bridge (#160 stage 2)', () => {
  it('persists out-of-turn ACP async failure & completion to SQLite, broadcasts SSE, emits acp-async turn events, deduplicates, and flushes cleanly before next turn', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agentdock-runtime-idle-async-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    const fixture = join(dir, 'async-runtime-agent.mjs');
    const triggerPath = join(dir, 'runtime-idle-trigger.json');
    await writeFile(
      fixture,
      `import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import readline from 'node:readline';
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
const triggerPath = ${JSON.stringify(triggerPath)};
let sid = 'acp-rt-session-1';
const timers = [];

const emitFailOnce = () => {
  send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'bg-task-1',
        title: '数据回填任务',
        status: 'failed',
        content: [{ type: 'content', content: { type: 'text', text: '连接超时 api_key=sk-secret9876543210' } }]
      }
    }
  });
  send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '后台数据回填失败，请检查上游凭证。' } }
    }
  });
};

const poller = setInterval(() => {
  if (!existsSync(triggerPath)) return;
  let cmd;
  try {
    cmd = JSON.parse(readFileSync(triggerPath, 'utf8'));
    unlinkSync(triggerPath);
  } catch {
    return;
  }
  if (cmd.kind === 'fail-with-dup') {
    emitFailOnce();
    // 模拟短时间内重复推同一条失败通知（须被 runtime 60s 指纹去重吞掉）
    timers.push(setTimeout(() => emitFailOnce(), 220));
  } else if (cmd.kind === 'complete') {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '后台编译已完成，产物校验通过。' } }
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
    return send({ jsonrpc: '2.0', id, result: { protocolVersion: params.protocolVersion, agentCapabilities: { loadSession: true }, authMethods: [] } });
  }
  if (method === 'session/new' || method === 'session/load') {
    sid = params.sessionId || sid;
    return send({ jsonrpc: '2.0', id, result: { sessionId: sid } });
  }
  if (method === 'session/prompt') {
    const prompt = params.prompt?.[0]?.text || '';
    const sessionId = params.sessionId || sid;
    sid = sessionId;
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '主回合完成：' + prompt } } } });
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  }
});
process.on('SIGTERM', () => { clearInterval(poller); for (const t of timers) clearTimeout(t); process.exit(0); });
`
    );

    const repos = createRepositories(join(dir, 'test.db'));
    const agent: AgentConfig = {
      id: 'antigravity-e2e',
      name: 'Antigravity E2E',
      command: process.execPath,
      args: [fixture],
      protocol: 'acp',
      cwd: dir,
      env: {},
      permissionMode: 'full-trust',
      timeout: 15,
      capabilities: { pause: false, resume: true },
      builtin: false
    };

    let activeDebounceMs = 80;
    const runtime = new AgentDockRuntime(repos, {
      probeAgent: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      createDriver: (cfg, _protocol, onEvent, _onExit, session) => new AcpxAdapter(cfg, {
        sessionKey: session.id,
        idleUpdateDebounceMs: activeDebounceMs,
        onEvent: (event: NormalizedDriverEvent) => onEvent(event)
      })
    });
    cleanups.push(async () => {
      await runtime.shutdown();
      repos.close();
    });

    await runtime.initialize([agent]);
    const session = await runtime.start({ agentId: agent.id, cwd: dir });
    const liveEvents: AgentEvent[] = [];
    const turnEvents: RuntimeTurnEvent[] = [];
    runtime.subscribe(session.id, ev => liveEvents.push(ev));
    runtime.onTurnEvent(ev => turnEvents.push(ev));

    // 1. 正常回合结束后，在真实空闲态触发后台失败通知 + 重复推送
    await runtime.send(session.id, 'run-bg-fail');

    await writeFile(triggerPath, JSON.stringify({ kind: 'fail-with-dup' }));
    await waitFor(() => turnEvents.some(e => e.taskOrigin === ACP_ASYNC_UPDATE_ORIGIN), 4_000);
    // 等待足够久确认第二条完全相同的重复推送被 60s 指纹去重吸收
    await new Promise(resolve => setTimeout(resolve, 450));

    const asyncTurnEvents = turnEvents.filter(e => e.taskOrigin === ACP_ASYNC_UPDATE_ORIGIN);
    expect(asyncTurnEvents).toHaveLength(1);
    expect(asyncTurnEvents[0]).toMatchObject({
      kind: 'failed',
      sessionId: session.id,
      taskOrigin: ACP_ASYNC_UPDATE_ORIGIN
    });
    // 刻意省略 durationMs，避免被 NotificationService 的 minDurationSec 抑制
    expect(asyncTurnEvents[0]!.durationMs).toBeUndefined();
    expect(asyncTurnEvents[0]!.error).toBeTruthy();
    expect(asyncTurnEvents[0]!.summary).not.toContain('sk-secret9876543210');

    // SQLite 持久化与 SSE 实时推送双一致，且不破坏 session.state（保持 idle）
    const persistedAfterFail = await runtime.getEvents(session.id);
    const asyncTexts = persistedAfterFail.filter(e => e.type === 'text' && (e.data as any)?.source === ACP_IDLE_ASYNC_EVENT_SOURCE);
    expect(asyncTexts).toHaveLength(1);
    expect((asyncTexts[0]!.data as any).text).toContain('后台任务异常通知');
    expect((asyncTexts[0]!.data as any).text).toContain('后台数据回填失败');
    expect((asyncTexts[0]!.data as any).text).toContain('[REDACTED]');
    expect((asyncTexts[0]!.data as any).text).not.toContain('sk-secret9876543210');

    // SSE 实时流也收到了相同落库事件
    expect(liveEvents.some(e => e.id === asyncTexts[0]!.id)).toBe(true);
    // 会话状态保持原有终态（completed），未被污染为 failed
    const latestSession = await runtime.getSession(session.id);
    expect(latestSession?.state).toBe('completed');

    // 2. 验证：空闲防抖缓冲期内发起新回合时，异步通知严格排在新回合 user 锚点之前（零跨轮次串序）
    await runtime.stop(session.id);
    activeDebounceMs = 5_000;
    const session2 = await runtime.start({ agentId: agent.id, cwd: dir });
    await runtime.send(session2.id, 'run-bg-buffered');

    await writeFile(triggerPath, JSON.stringify({ kind: 'complete' }));
    // 等待后台异步完成消息进入适配器缓冲区（防抖 5000ms，尚未冲刷）
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(turnEvents.filter(e => e.taskOrigin === ACP_ASYNC_UPDATE_ORIGIN)).toHaveLength(1);

    // 在缓冲期内直接发下一轮消息
    await runtime.send(session2.id, 'next-user-turn');

    const allEvents = await runtime.getEvents(session2.id);
    const completedAsyncEvent = allEvents.find(
      e => e.type === 'text' && (e.data as any)?.source === ACP_IDLE_ASYNC_EVENT_SOURCE && (e.data as any)?.outcome === 'completed'
    );
    const nextUserAnchor = allEvents.find(
      e => e.type === 'text' && (e.data as any)?.role === 'user' && (e.data as any)?.text === 'next-user-turn'
    );
    expect(completedAsyncEvent).toBeDefined();
    expect(nextUserAnchor).toBeDefined();
    expect(completedAsyncEvent!.sequence).toBeLessThan(nextUserAnchor!.sequence);

    const allAsyncTurns = turnEvents.filter(e => e.taskOrigin === ACP_ASYNC_UPDATE_ORIGIN);
    expect(allAsyncTurns).toHaveLength(2);
    expect(allAsyncTurns[1]!.sessionId).toBe(session2.id);
    expect(allAsyncTurns[1]!.kind).toBe('completed');
    expect(allAsyncTurns[1]!.summary).toContain('后台编译已完成');

    // 3. 验证 Issue #209：空闲态收到 Warning: 诊断文本时，既不落库 acp_idle_async 文本也不触发 acp-async 外部通知
    await writeFile(triggerPath, JSON.stringify({ kind: 'warning' }));
    await new Promise(resolve => setTimeout(resolve, 250));
    await runtime.send(session2.id, 'after-idle-warning');

    const eventsAfterWarning = await runtime.getEvents(session2.id);
    const asyncAfterWarning = eventsAfterWarning.filter(
      e => e.type === 'text' && (e.data as any)?.source === ACP_IDLE_ASYNC_EVENT_SOURCE
    );
    expect(asyncAfterWarning).toHaveLength(1);
    expect(turnEvents.filter(e => e.taskOrigin === ACP_ASYNC_UPDATE_ORIGIN)).toHaveLength(2);
  });
});
