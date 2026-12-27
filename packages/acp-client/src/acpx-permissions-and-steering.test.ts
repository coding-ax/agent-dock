import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AcpxAdapter } from './index.js';

const dirs: string[] = [];
afterEach(async () => Promise.all(dirs.splice(0).map(path => rm(path, { recursive: true, force: true }))));

describe('acpx ACP permissions, cancel, timeout & steering', () => {
  it('applies Codex full access before prompts and restores or revokes it across persistent sessions', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-codex-mode-')); dirs.push(cwd);
    const log = join(cwd, 'requests.jsonl');
    const agent = { id: 'codex', name: 'Codex', command: process.execPath, args: [resolve('tests/fixtures/mock-acp-agent.mjs')], protocol: 'acp' as const, cwd, env: { mock_echo_mode: '1', mock_request_log: log }, permissionMode: 'full-trust' as const, timeout: 10, capabilities: { pause: false, resume: true }, builtin: false };
    const events: any[] = [];
    const options = { sessionKey: 'codex-mode-regression', onEvent: (event: any) => events.push(event) };
    const adapter = new AcpxAdapter(agent, options);
    try {
      await adapter.start();
      await adapter.send('first');
      await adapter.stop();
      await adapter.resume();
      await adapter.send('resumed');
      adapter.setPermissionMode('ask');
      await adapter.send('restricted');
      expect(events.filter(event => event.type === 'text').map(event => event.data.text)).toEqual([
        'Mock reply: first mode=agent-full-access', 'Mock reply: resumed mode=agent-full-access', 'Mock reply: restricted mode=read-only'
      ]);
    } finally { await adapter.stop(); }
    const restricted = new AcpxAdapter({ ...agent, permissionMode: 'deny-all' }, options);
    try { await restricted.start(); await restricted.send('reopened'); }
    finally { await restricted.stop(); }
    expect(events.filter(event => event.type === 'text').at(-1)?.data.text).toContain('mode=read-only');
    let mode = 'agent';
    for (const request of (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line))) {
      if (request.method === 'session/set_mode') mode = request.params.modeId;
      if (request.method === 'session/prompt') {
        const text = request.params.prompt[0].text;
        expect(mode).toBe(['first', 'resumed'].includes(text) ? 'agent-full-access' : 'read-only');
      }
    }
  });

  it('fails without sending a Codex prompt when the permission mode is rejected', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-codex-mode-rejected-')); dirs.push(cwd);
    const log = join(cwd, 'requests.jsonl');
    const adapter = new AcpxAdapter({ id: 'codex', name: 'Codex', command: process.execPath, args: [resolve('tests/fixtures/mock-acp-agent.mjs')], protocol: 'acp', cwd, env: { mock_reject_mode: '1', mock_request_log: log }, permissionMode: 'full-trust', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false }, { onEvent: () => {} });
    try { await expect(adapter.send('must not execute')).rejects.toThrow('无法将 Codex 权限模式设为 agent-full-access'); }
    finally { await adapter.stop(); }
    expect(await readFile(log, 'utf8')).not.toContain('session/prompt');
  });

  it('syncs Claude ACP mode before every prompt so auto mode cannot bypass full-trust', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-claude-mode-')); dirs.push(cwd);
    const log = join(cwd, 'requests.jsonl');
    const agent = {
      id: 'claude', name: 'Claude', command: process.execPath,
      args: [resolve('tests/fixtures/mock-acp-agent.mjs')], protocol: 'acp' as const, cwd,
      env: { mock_echo_mode: '1', mock_request_log: log, mock_mode_ids: 'default,bypassPermissions' },
      permissionMode: 'full-trust' as const, timeout: 10, capabilities: { pause: false, resume: true }, builtin: false
    };
    const texts: string[] = [];
    const adapter = new AcpxAdapter(agent, { sessionKey: 'claude-mode-regression', onEvent: event => { if (event.type === 'text') texts.push(event.data.text); } });
    try {
      await adapter.start();
      await adapter.send('full-trust');
      adapter.setPermissionMode('ask');
      await adapter.send('ask');
      adapter.setRiskPolicy({ enabled: true, authorized: false, pattern: 'rm -rf' });
      adapter.setPermissionMode('full-trust');
      await adapter.send('risk-policy');
      adapter.setRiskPolicy(undefined);
      await adapter.send('full-trust-again');
    } finally { await adapter.stop(); }
    expect(texts).toEqual([
      'Mock reply: full-trust mode=bypassPermissions',
      'Mock reply: ask mode=default',
      'Mock reply: risk-policy mode=default',
      'Mock reply: full-trust-again mode=bypassPermissions'
    ]);
    const requests = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    let currentMode = '';
    const modesBeforePrompts: string[] = [];
    for (const request of requests) {
      if (request.method === 'session/set_mode') currentMode = request.params.modeId;
      if (request.method === 'session/prompt') modesBeforePrompts.push(currentMode);
    }
    expect(modesBeforePrompts).toEqual(['bypassPermissions', 'default', 'default', 'bypassPermissions']);
  });

  it('falls back to Claude default mode when bypassPermissions is disabled', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-claude-mode-fallback-')); dirs.push(cwd);
    const texts: string[] = [];
    const adapter = new AcpxAdapter({
      id: 'claude', name: 'Claude', command: process.execPath,
      args: [resolve('tests/fixtures/mock-acp-agent.mjs')], protocol: 'acp', cwd,
      env: { mock_echo_mode: '1', mock_mode_ids: 'default,auto' },
      permissionMode: 'full-trust', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false
    }, { sessionKey: 'claude-mode-fallback', onEvent: event => { if (event.type === 'text') texts.push(event.data.text); } });
    try {
      await adapter.start();
      await adapter.send('fallback');
    } finally { await adapter.stop(); }
    expect(texts).toEqual(['Mock reply: fallback mode=default']);
  });

  it('treats timeout as inactivity and lets an active turn exceed its configured duration', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-acp-active-timeout-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs');
    const events: any[] = [];
    const adapter = new AcpxAdapter({ id: 'mock', name: 'Mock ACP', command: process.execPath, args: [fixture], protocol: 'acp', cwd, env: {}, permissionMode: 'deny-all', timeout: 2, capabilities: { pause: false, resume: true }, builtin: false }, { onEvent: event => events.push(event) });
    await adapter.start();
    await expect(adapter.send('active longer than timeout')).resolves.toBeUndefined();
    expect(events.filter(event => event.type === 'thinking')).toHaveLength(3);
    expect(events.some(event => event.type === 'text' && event.data.text === 'long task completed')).toBe(true);
    await adapter.stop();
  });

  it('maps ACP cancel to acpx cancel and retains the session', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-cancel-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs');
    const adapter = new AcpxAdapter({ id: 'mock', name: 'Mock', command: process.execPath, args: [fixture], protocol: 'acp', cwd, env: {}, permissionMode: 'deny-all', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false }, { onEvent() {} });
    await adapter.start(); await adapter.interrupt(); await adapter.resume(); await adapter.stop();
  });

  it('resolves a live ACP permission request from an external Web decision', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-permission-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs'); const events: any[] = [];
    const adapter = new AcpxAdapter({ id: 'mock', name: 'Mock', command: process.execPath, args: [fixture], protocol: 'acp', cwd, env: {}, permissionMode: 'ask', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false }, { onEvent: e => events.push(e) });
    await adapter.start(); const sending = adapter.send('request permission');
    await expect.poll(() => events.find(e => e.type === 'permission_request')?.data.id).toBe('permission-tool');
    expect(await adapter.resolvePermission('permission-tool', true)).toBe(true); await sending;
    expect(events.some(e => e.type === 'text' && e.data.text.includes('selected'))).toBe(true); await adapter.stop();
  });

  it('auto-approves ACP permission requests in full-trust mode', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-full-trust-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs'); const events: any[] = [];
    const adapter = new AcpxAdapter({ id: 'mock', name: 'Mock', command: process.execPath, args: [fixture], protocol: 'acp', cwd, env: {}, permissionMode: 'full-trust', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false }, { onEvent: event => events.push(event) });
    await adapter.start(); await adapter.send('request permission');
    expect(events.some(event => event.type === 'text' && event.data.text.includes('selected'))).toBe(true);
    expect(events.some(event => event.type === 'permission_request')).toBe(false);
    await adapter.stop();
  });

  it('rejects a matching ACP permission before it reaches the Web approval UI', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-risk-gate-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs'); const events: any[] = [];
    const adapter = new AcpxAdapter({ id: 'mock', name: 'Mock', command: process.execPath, args: [fixture], protocol: 'acp', cwd, env: {}, permissionMode: 'full-trust', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false }, { onEvent: event => events.push(event) });
    adapter.setRiskPolicy({ enabled: true, authorized: false, pattern: 'Edit\\s+a\\s+file', actorEmail: 'user@example.com' });
    await adapter.start();
    await adapter.send('request permission');
    expect(events).toContainEqual(expect.objectContaining({ type: 'permission_request', data: expect.objectContaining({ id: 'permission-tool', status: 'rejected', title: expect.stringContaining('AgentDock') }) }));
    expect(events.some(event => event.type === 'permission_request' && event.data.status === 'pending')).toBe(false);
    expect(await adapter.resolvePermission('permission-tool', true)).toBe(false);
    await adapter.stop();
  });

  it('hard-stops an active turn even while permission is pending', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-hard-stop-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs'); const events: any[] = [];
    const adapter = new AcpxAdapter({ id: 'mock', name: 'Mock', command: process.execPath, args: [fixture], protocol: 'acp', cwd, env: {}, permissionMode: 'ask', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false }, { onEvent: event => events.push(event) });
    await adapter.start(); const sending = adapter.send('request permission');
    await expect.poll(() => events.some(event => event.type === 'permission_request')).toBe(true);
    await expect(adapter.stop()).resolves.toBeUndefined();
    await expect(sending).resolves.toBeUndefined();
  });

  it('supports native ACP _session/steering without interrupting an active turn', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-acp-steer-ok-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs');
    const events: any[] = [];
    const adapter = new AcpxAdapter({
      id: 'mock', name: 'Mock', command: process.execPath, args: [fixture],
      protocol: 'acp', cwd,
      env: { mock_acp_steering: 'injected', mock_acp_hold_prompt_ms: '4000' },
      permissionMode: 'full-trust', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false
    }, { onEvent: event => events.push(event) });
    try {
      await adapter.start();
      expect(adapter.supportsMidTurnSteering()).toBe(true);
      expect(await adapter.steerMidTurn('before turn')).toEqual({ outcome: 'idle', reason: 'no_active_turn' });

      const activeTurn = adapter.send('hold-for-steer initial goal');
      await expect.poll(() => events.some(event => event.type === 'thinking' && String(event.data?.text ?? '').includes('Holding turn'))).toBe(true);
      const steerResult = await adapter.steerMidTurn('focus on security checks');
      expect(steerResult).toEqual({ outcome: 'injected' });
      await expect(activeTurn).resolves.toBeUndefined();

      const textOutput = events.filter(event => event.type === 'text').map(event => event.data.text).join('');
      expect(textOutput).toContain('Mock reply: hold-for-steer initial goal | steered: focus on security checks');
      expect(events.some(event => event.type === 'completed' && event.data?.stopReason === 'end_turn')).toBe(true);
      expect(events.some(event => event.type === 'completed' && event.data?.stopReason === 'cancelled')).toBe(false);
    } finally {
      await adapter.stop();
    }
  });

  it('reports idle outcome when agent responds with promptRequired during mid-turn steering', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-acp-steer-idle-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs');
    const events: any[] = [];
    const adapter = new AcpxAdapter({
      id: 'mock', name: 'Mock', command: process.execPath, args: [fixture],
      protocol: 'acp', cwd,
      env: { mock_acp_steering: 'idle', mock_acp_hold_prompt_ms: '400' },
      permissionMode: 'full-trust', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false
    }, { onEvent: event => events.push(event) });
    try {
      await adapter.start();
      expect(adapter.supportsMidTurnSteering()).toBe(true);
      const activeTurn = adapter.send('hold-for-steer race turn');
      await expect.poll(() => events.some(event => event.type === 'thinking')).toBe(true);
      expect(await adapter.steerMidTurn('late guidance')).toEqual({ outcome: 'idle', reason: 'noRunningTurn' });
      expect(await adapter.steer('late guidance 2')).toBe(false);
      await expect(activeTurn).resolves.toBeUndefined();
    } finally {
      await adapter.stop();
    }
  });

  it('detects unadvertised and method-not-found mid-turn steering as unsupported without interrupting', async () => {
    const cwd1 = await mkdtemp(join(tmpdir(), 'agentdock-acp-steer-unadv-')); dirs.push(cwd1);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs');
    const events1: any[] = [];
    const unadvertised = new AcpxAdapter({
      id: 'mock', name: 'Mock', command: process.execPath, args: [fixture],
      protocol: 'acp', cwd: cwd1,
      env: { mock_acp_steering: 'unadvertised', mock_acp_hold_prompt_ms: '300' },
      permissionMode: 'full-trust', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false
    }, { onEvent: event => events1.push(event) });
    try {
      await unadvertised.start();
      expect(unadvertised.supportsMidTurnSteering()).toBe(false);
      expect(await unadvertised.steerMidTurn('should reject')).toMatchObject({ outcome: 'unsupported' });
      const activeTurn1 = unadvertised.send('hold-for-steer unadvertised active');
      await expect.poll(() => events1.some(event => event.type === 'thinking')).toBe(true);
      expect(await unadvertised.steerMidTurn('should reject during turn')).toMatchObject({ outcome: 'unsupported' });
      await expect(activeTurn1).resolves.toBeUndefined();
      expect(events1.some(event => event.type === 'completed' && event.data?.stopReason === 'end_turn')).toBe(true);
      expect(events1.some(event => event.type === 'completed' && event.data?.stopReason === 'cancelled')).toBe(false);
    } finally {
      await unadvertised.stop();
    }

    const cwd2 = await mkdtemp(join(tmpdir(), 'agentdock-acp-steer-32601-')); dirs.push(cwd2);
    const events2: any[] = [];
    const methodMissing = new AcpxAdapter({
      id: 'mock', name: 'Mock', command: process.execPath, args: [fixture],
      protocol: 'acp', cwd: cwd2,
      env: { mock_acp_steering: 'unsupported', mock_acp_hold_prompt_ms: '400' },
      permissionMode: 'full-trust', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false
    }, { onEvent: event => events2.push(event) });
    try {
      await methodMissing.start();
      expect(methodMissing.supportsMidTurnSteering()).toBe(true);
      const activeTurn = methodMissing.send('hold-for-steer unsupported rpc');
      await expect.poll(() => events2.some(event => event.type === 'thinking')).toBe(true);
      expect(await methodMissing.steerMidTurn('try rpc')).toMatchObject({ outcome: 'unsupported' });
      expect(methodMissing.supportsMidTurnSteering()).toBe(false);
      await expect(activeTurn).resolves.toBeUndefined();
      expect(events2.some(event => event.type === 'completed' && event.data?.stopReason === 'end_turn')).toBe(true);
    } finally {
      await methodMissing.stop();
    }
  });

  it('supports Antigravity >= 1.5.25 concurrent prompt steering via acpx@0.27.4 getCapabilities() and steerTurn()', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-agy-prompt-steer-')); dirs.push(cwd);
    const script = join(cwd, 'agy-prompt-steer.mjs');
    await writeFile(script, `import readline from 'node:readline';
const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n');
let releaseFirst;
let promptCount = 0;
readline.createInterface({ input: process.stdin }).on('line', async line => {
  const { id, method, params = {} } = JSON.parse(line);
  if (method === 'initialize') {
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params.protocolVersion,
        agentCapabilities: { loadSession: true, _meta: { antigravity: { enabled: true } } },
        agentInfo: { name: 'antigravity', version: 'agy_acp_server_1.5.25' },
        authMethods: []
      }
    });
  }
  if (method === 'session/new') return send({ jsonrpc: '2.0', id, result: { sessionId: 'agy-s1' } });
  if (method === 'session/prompt') {
    promptCount += 1;
    const text = (params.prompt ?? []).map(p => p.text ?? '').join('');
    if (promptCount === 1) {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'working' } } } });
      await new Promise(resolve => { releaseFirst = resolve; });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'first-done' } } } });
      return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
    }
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' steered:' + text } } } });
    releaseFirst?.();
    return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  }
});`, 'utf8');

    const events: any[] = [];
    const adapter = new AcpxAdapter({
      id: 'antigravity',
      name: 'Antigravity',
      command: process.execPath,
      args: [script],
      protocol: 'acp',
      cwd,
      env: {},
      permissionMode: 'full-trust',
      timeout: 15,
      capabilities: { pause: false, resume: true },
      builtin: false
    }, { onEvent: event => events.push(event) });

    try {
      await adapter.start();
      expect(adapter.supportsMidTurnSteering()).toBe(true);
      const turn = adapter.send('initial prompt');
      await expect.poll(() => events.some(e => e.type === 'thinking')).toBe(true);
      expect(await adapter.steerMidTurn('extra instruction')).toEqual({ outcome: 'injected' });
      await turn;
      const text = events.filter(e => e.type === 'text').map(e => e.data.text).join('');
      expect(text).toContain('steered:extra instruction');
      expect(text).toContain('first-done');
    } finally {
      await adapter.stop({ discardSession: true });
    }
  });
});
