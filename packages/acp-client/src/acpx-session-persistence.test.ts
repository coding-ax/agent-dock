import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createRuntimeStore } from 'acpx/runtime';
import { AcpxAdapter } from './index.js';

const dirs: string[] = [];
afterEach(async () => Promise.all(dirs.splice(0).map(path => rm(path, { recursive: true, force: true }))));

function agentConfig() {
  return { id: 'mock', name: 'Mock', command: process.execPath, args: [], protocol: 'acp' as const, env: {}, permissionMode: 'ask' as const, timeout: 10, capabilities: { pause: false, resume: true }, builtin: false };
}

describe('acpx ACP session persistence, config sync & #198 rebuild delegation', () => {
  it('switches to a newly advertised model when the persisted catalog is stale', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-stale-model-catalog-')); dirs.push(cwd);
    const fixture = join(cwd, 'agent.mjs');
    await writeFile(fixture, `import readline from 'node:readline';
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
const options = currentValue => [{ id: 'model', category: 'model', currentValue, options: ['model-a', 'model-b'].map(value => ({ value, name: value })) }];
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params = {} } = JSON.parse(line);
  if (method === 'initialize') return send({ jsonrpc: '2.0', id, result: { protocolVersion: params.protocolVersion, agentCapabilities: { loadSession: true }, authMethods: [] } });
  if (method === 'session/new' || method === 'session/load') return send({ jsonrpc: '2.0', id, result: { sessionId: params.sessionId || 'model-session', configOptions: options('model-a') } });
  if (method === 'session/set_config_option') return send(params.value === 'model-b'
    ? { jsonrpc: '2.0', id, result: { configOptions: options('model-b') } }
    : { jsonrpc: '2.0', id, error: { code: -32602, message: 'Unsupported model' } });
});`);
    const adapter = new AcpxAdapter({ id: 'mock', name: 'Mock', command: process.execPath, args: [fixture], protocol: 'acp', cwd, env: {}, model: 'model-a', permissionMode: 'deny-all', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false }, { sessionKey: 'stale-model-catalog', onEvent() {} });
    try {
      await adapter.start();
      const store = createRuntimeStore({ stateDir: join(cwd, '.agentdock', 'acpx') });
      const record = (await store.load('stale-model-catalog'))!;
      record.acpx!.config_options!.find(option => option.id === 'model')!.options = [{ value: 'model-a', name: 'model-a' }];
      await store.save(record);
      await expect(adapter.setModel('model-b')).resolves.toBeUndefined();
      expect(adapter.agent.model).toBe('model-b');
    } finally { await adapter.stop({ discardSession: true }); }
  });

  it('reuses cached configOptions during live switches and syncs dormant model/reasoningEffort changes on wake', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-dormant-sync-')); dirs.push(cwd);
    const fixture = join(cwd, 'agent.mjs');
    const logFile = join(cwd, 'ops.jsonl');
    await writeFile(fixture, `import readline from 'node:readline';
import { appendFileSync } from 'node:fs';
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
let currentModel = 'model-a';
let currentEffort = 'medium';
const options = () => [
  { id: 'model', category: 'model', type: 'select', currentValue: currentModel, options: ['model-a', 'model-b'].map(value => ({ value, name: value })) },
  { id: 'effort', category: 'thought_level', type: 'select', currentValue: currentEffort, options: ['low', 'medium', 'high'].map(value => ({ value, name: value })) }
];
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params = {} } = JSON.parse(line);
  appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ method, params }) + '\\n');
  if (method === 'initialize') return send({ jsonrpc: '2.0', id, result: { protocolVersion: params.protocolVersion, agentCapabilities: { loadSession: true }, authMethods: [] } });
  if (method === 'session/new' || method === 'session/load') return send({ jsonrpc: '2.0', id, result: { sessionId: params.sessionId || 'dormant-sync', configOptions: options() } });
  if (method === 'session/set_config_option') {
    if (params.configId === 'model') currentModel = params.value;
    if (params.configId === 'effort') currentEffort = params.value;
    return send({ jsonrpc: '2.0', id, result: { configOptions: options() } });
  }
  if (method === 'session/prompt') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: currentModel + ':' + currentEffort } } } });
    return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  }
});`);
    const baseAgent = { id: 'mock', name: 'Mock', command: process.execPath, args: [fixture], protocol: 'acp' as const, cwd, env: {}, permissionMode: 'deny-all' as const, timeout: 10, capabilities: { pause: false, resume: true }, builtin: false };
    const first = new AcpxAdapter({ ...baseAgent, model: 'model-a', reasoningEffort: 'low' }, { sessionKey: 'dormant-sync', onEvent() {} });
    try {
      await first.start();
      expect(first.getConfigOptions()?.find(o => o.id === 'model')?.currentValue).toBe('model-a');
      await first.setReasoningEffort('high');
      expect(first.getConfigOptions()?.find(o => o.id === 'effort')?.currentValue).toBe('high');
      await first.stop();
    } catch (error) {
      await first.stop({ discardSession: true });
      throw error;
    }

    const texts: string[] = [];
    const woken = new AcpxAdapter({ ...baseAgent, model: 'model-b', reasoningEffort: 'low' }, { sessionKey: 'dormant-sync', onEvent: e => { if (e.type === 'text') texts.push(e.data.text); } });
    try {
      await woken.start();
      await woken.send('check');
      expect(texts.join('')).toBe('model-b:low');
    } finally { await woken.stop({ discardSession: true }); }
  });

  it('recreates a persistent ACP session when the agent no longer recognizes its id', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-stale-session-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs');
    const config = { id: 'mock', name: 'Mock', command: process.execPath, args: [fixture], protocol: 'acp' as const, cwd, env: { mock_acp_reject_unknown_load: '1' }, permissionMode: 'deny-all' as const, timeout: 10, capabilities: { pause: false, resume: true }, builtin: false };
    const first = new AcpxAdapter(config, { sessionKey: 'same-agentdock-session', onEvent() {} });
    await first.start(); await first.stop();
    const second = new AcpxAdapter(config, { sessionKey: 'same-agentdock-session', onEvent() {} });
    await expect(second.start()).resolves.toBeUndefined();
    await expect(second.send('after stale session')).resolves.toBeUndefined();
    await second.stop();
  });

  it('propagates missing persistent session errors from send() when recoverMissingSessionOnSend is false (#198)', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-stale-session-delegate-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs');
    const config = { id: 'mock', name: 'Mock', command: process.execPath, args: [fixture], protocol: 'acp' as const, cwd, env: { mock_acp_reject_unknown_load: '1' }, permissionMode: 'deny-all' as const, timeout: 10, capabilities: { pause: false, resume: true }, builtin: false };
    const first = new AcpxAdapter(config, { sessionKey: 'delegated-stale-session', onEvent() {} });
    await first.start(); await first.stop();
    const second = new AcpxAdapter(config, {
      sessionKey: 'delegated-stale-session',
      recoverMissingSessionOnSend: false,
      onEvent() {}
    });
    try {
      await expect(second.start()).resolves.toBeUndefined();
      await expect(second.send('after stale session')).rejects.toThrow(/resource not found|could not be resumed/i);
      expect(second.consumeSessionRebuilt()).toBe(false);
    } finally {
      await second.stop({ discardSession: true });
    }
  });

  it('persists reset_on_next_ensure when runtime.close() throws on discardSession and propagates standalone reset errors (#198)', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-stop-discard-hardening-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs');
    const config = { id: 'mock', name: 'Mock', command: process.execPath, args: [fixture], protocol: 'acp' as const, cwd, env: {}, permissionMode: 'deny-all' as const, timeout: 10, capabilities: { pause: false, resume: true }, builtin: false };
    const sessionKey = 'stop-discard-error-handling';
    const store = createRuntimeStore({ stateDir: join(cwd, '.agentdock', 'acpx') });

    const adapter1 = new AcpxAdapter(config, { sessionKey, onEvent() {} });
    await adapter1.start();
    const internal1 = adapter1 as unknown as {
      handle: unknown;
      runtime: { close: (input: { handle: unknown; reason?: string }) => Promise<void> };
    };
    const originalHandle1 = internal1.handle;
    const originalClose1 = internal1.runtime.close.bind(internal1.runtime);
    internal1.runtime.close = async () => { throw new Error('simulated close failure'); };
    try {
      await expect(adapter1.stop({ discardSession: true })).rejects.toThrow('simulated close failure');
      const recordAfterCloseErr = await store.load(sessionKey);
      expect(recordAfterCloseErr?.acpx?.reset_on_next_ensure).toBe(true);
    } finally {
      internal1.runtime.close = originalClose1;
      await originalClose1({ handle: originalHandle1, reason: 'test cleanup' }).catch(() => undefined);
    }

    const adapter2 = new AcpxAdapter(config, { sessionKey, onEvent() {} });
    await adapter2.start();
    const internal2 = adapter2 as unknown as {
      sessionStore: { save: (record: unknown) => Promise<void> };
    };
    const originalSave2 = internal2.sessionStore.save.bind(internal2.sessionStore);
    internal2.sessionStore.save = async () => { throw new Error('simulated disk full on reset'); };
    try {
      await expect(adapter2.stop({ discardSession: true })).rejects.toThrow('simulated disk full on reset');
    } finally {
      internal2.sessionStore.save = originalSave2;
      await adapter2.stop({ discardSession: true }).catch(() => undefined);
    }

    const adapter3 = new AcpxAdapter(config, { sessionKey, onEvent() {} });
    await adapter3.start();
    const internal3 = adapter3 as unknown as {
      handle: unknown;
      runtime: { close: (input: { handle: unknown; reason?: string }) => Promise<void> };
      sessionStore: { save: (record: unknown) => Promise<void> };
    };
    const originalHandle3 = internal3.handle;
    const originalClose3 = internal3.runtime.close.bind(internal3.runtime);
    const originalSave3 = internal3.sessionStore.save.bind(internal3.sessionStore);
    internal3.runtime.close = async () => { throw new Error('primary close failure'); };
    internal3.sessionStore.save = async () => { throw new Error('secondary reset failure'); };
    try {
      await expect(adapter3.stop({ discardSession: true })).rejects.toThrow('primary close failure');
    } finally {
      internal3.runtime.close = originalClose3;
      internal3.sessionStore.save = originalSave3;
      await originalClose3({ handle: originalHandle3, reason: 'test cleanup' }).catch(() => undefined);
    }
  });

  it('persists the system prompt with ACPX keys and reuses it for the same session', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-system-prompt-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs');
    const sessionKey = 'system-prompt-session';
    const base = { ...agentConfig(), cwd, command: process.execPath, args: [fixture] };
    const first = new AcpxAdapter({ ...base, systemPrompt: 'original session prompt' }, { sessionKey, onEvent() {} });
    await first.start(); await first.stop();

    const store = createRuntimeStore({ stateDir: join(cwd, '.agentdock', 'acpx') });
    expect((await store.load(sessionKey))?.acpx?.session_options?.system_prompt).toBe('original session prompt');

    const restored = new AcpxAdapter({ ...base, systemPrompt: 'new global prompt' }, { sessionKey, onEvent() {} });
    await restored.start(); await restored.stop();
    expect((await store.load(sessionKey))?.acpx?.session_options?.system_prompt).toBe('original session prompt');
  });

  it('preserves uppercase and mixed-case environment names across persistent sessions', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-env-case-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs');
    const sessionKey = 'case-sensitive-environment';
    const env = { AGENTDOCK_TEST_UPPER: 'VaLuE=中文', AgentDock_Test_Mixed: 'MiXeD', agentdock_test_lower: 'lower' };
    const base = { ...agentConfig(), cwd, command: process.execPath, args: [fixture] };
    const events: any[] = [];
    const first = new AcpxAdapter({ ...base, env }, { sessionKey, onEvent: event => events.push(event) });
    try {
      await first.start(); await first.send('inspect test environment');
      expect(JSON.parse(events.filter(event => event.type === 'text').map(event => event.data.text).join(''))).toEqual(env);
    } finally { await first.stop(); }
    const store = createRuntimeStore({ stateDir: join(cwd, '.agentdock', 'acpx') });
    expect((await store.load(sessionKey))?.acpx?.session_options?.env).toEqual(env);
    events.length = 0;
    const restored = new AcpxAdapter({ ...base, env: {} }, { sessionKey, onEvent: event => events.push(event) });
    try {
      await restored.start(); await restored.send('inspect test environment');
      expect(JSON.parse(events.filter(event => event.type === 'text').map(event => event.data.text).join(''))).toEqual(env);
    } finally { await restored.stop(); }
    expect((await store.load(sessionKey))?.acpx?.session_options?.env).toEqual(env);
  });

  it('persists AgentDock group capability environment with snake_case keys', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-group-env-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs');
    const adapter = new AcpxAdapter({
      ...agentConfig(), cwd, command: process.execPath, args: [fixture],
      env: { agentdock_group_tools_url: 'http://127.0.0.1:4310/api/lark/agent-tools', agentdock_group_tools_token: 'scoped-token' }
    }, { sessionKey: 'group-capability-session', onEvent() {} });
    await expect(adapter.start()).resolves.toBeUndefined();
    await adapter.stop();
  });

  it('recreates a persisted ACP session once when its scoped group capability changes', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-group-env-refresh-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs');
    const sessionKey = 'group-capability-refresh-session';
    const base = { ...agentConfig(), cwd, command: process.execPath, args: [fixture] };
    const first = new AcpxAdapter({
      ...base,
      env: { agentdock_group_tools_url: 'http://127.0.0.1:4310/api/lark/agent-tools', agentdock_group_tools_token: 'legacy-random-token' }
    }, { sessionKey, onEvent() {} });
    await first.start(); await first.stop();
    const store = createRuntimeStore({ stateDir: join(cwd, '.agentdock', 'acpx') });
    expect((await store.load(sessionKey))?.acpx?.session_options?.env?.agentdock_group_tools_token).toBe('legacy-random-token');

    const second = new AcpxAdapter({
      ...base,
      env: { agentdock_group_tools_url: 'http://127.0.0.1:4310/api/lark/agent-tools', agentdock_group_tools_token: 'v1.stable-token' }
    }, { sessionKey, onEvent() {} });
    await second.start(); await second.stop();
    expect((await store.load(sessionKey))?.acpx?.session_options?.env?.agentdock_group_tools_token).toBe('v1.stable-token');
  });

  it('migrates legacy persisted desired_config_options fast-mode="on" to "fast" and retries on -32602 mismatch', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-fast-migrate-')); dirs.push(cwd);
    const store = createRuntimeStore({ stateDir: join(cwd, '.agentdock', 'acpx') });
    const sessionKey = 'codex-legacy-fast';
    const setConfigCalls: Array<{ key: string; value: string }> = [];
    let currentFastValue = 'off';
    const modernOptions = [
      { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'gpt-5.4', options: [{ value: 'gpt-5.4', name: 'GPT-5.4' }] },
      { id: 'fast-mode', name: 'Speed', category: 'speed', type: 'select', currentValue: currentFastValue, options: [{ value: 'off', name: 'Standard' }, { value: 'fast', name: 'Fast' }] }
    ];

    await store.save({
      schema: 'acpx.session.v1',
      acpxRecordId: sessionKey,
      acpSessionId: 'codex-thread-1',
      agentCommand: 'node codex-acp.mjs',
      cwd,
      createdAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
      lastSeq: 0,
      eventLog: {
        active_path: join(cwd, '.agentdock', 'acpx', `${sessionKey}.stream.ndjson`),
        segment_count: 1,
        max_segment_bytes: 64 * 1024 * 1024,
        max_segments: 1
      },
      closed: true,
      title: null,
      messages: [],
      updated_at: new Date().toISOString(),
      cumulative_token_usage: {},
      request_token_usage: {},
      acpx: {
        config_options: modernOptions,
        desired_config_options: { 'fast-mode': 'on' }
      }
    } as any);

    const adapter = new AcpxAdapter({
      id: 'codex',
      name: 'Codex',
      command: process.execPath,
      args: ['codex-acp.mjs'],
      protocol: 'acp',
      cwd,
      env: {},
      permissionMode: 'full-trust',
      timeout: 30,
      capabilities: { pause: false, resume: true },
      builtin: true
    }, { sessionKey, onEvent: () => undefined });

    let firstSetCall = true;
    (adapter as any).sessionStore = store;
    (adapter as any).runtime = {
      async ensureSession(input: any) {
        return { sessionKey: input.sessionKey, backend: 'acpx', runtimeSessionName: input.sessionKey };
      },
      async getStatus() {
        return {
          details: {
            configOptions: [
              { id: 'model', category: 'model', currentValue: 'gpt-5.4', options: [{ value: 'gpt-5.4', name: 'GPT-5.4' }] },
              { id: 'fast-mode', type: 'select', currentValue: currentFastValue, options: [{ value: 'off' }, { value: 'fast' }] }
            ]
          }
        };
      },
      async setMode() { return undefined; },
      async setConfigOption(input: { key: string; value: string }) {
        setConfigCalls.push({ key: input.key, value: input.value });
        if (firstSetCall && input.value === 'on') {
          firstSetCall = false;
          throw Object.assign(new Error('Invalid params'), { code: -32602 });
        }
        currentFastValue = input.value;
        return {
          configOptions: [
            { id: 'model', category: 'model', currentValue: 'gpt-5.4', options: [{ value: 'gpt-5.4', name: 'GPT-5.4' }] },
            { id: 'fast-mode', type: 'select', currentValue: currentFastValue, options: [{ value: 'off' }, { value: 'fast' }] }
          ]
        };
      },
      async close() { return undefined; }
    };

    await adapter.start();
    const migrated = await store.load(sessionKey);
    expect(migrated?.acpx?.desired_config_options?.['fast-mode']).toBe('fast');

    (adapter as any).cachedConfigOptions = [
      { id: 'fast-mode', type: 'select', currentValue: 'off', options: [{ value: 'off' }, { value: 'on' }] }
    ];
    await adapter.setFastMode(true);
    expect(setConfigCalls).toEqual([
      { key: 'fast-mode', value: 'on' },
      { key: 'fast-mode', value: 'fast' }
    ]);
    expect(await adapter.getFastModeStatus()).toEqual({ supported: true, enabled: true });
  });

  it('clears stale agent.reasoningEffort when switching to a model whose returned configOptions omit reasoning effort', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-clear-effort-on-model-switch-')); dirs.push(cwd);
    const fixture = join(cwd, 'agent.mjs');
    await writeFile(fixture, `import readline from 'node:readline';
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
const neonOptions = [
  { id: 'model', category: 'model', type: 'select', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini Neon' }, { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' }] },
  { id: 'thought_level', category: 'thought_level', type: 'select', currentValue: 'high', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] }
];
const orchestratorOptions = [
  { id: 'model', category: 'model', type: 'select', currentValue: 'gemini-pro-orchestrator-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini Neon' }, { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' }] }
];
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params = {} } = JSON.parse(line);
  if (method === 'initialize') return send({ jsonrpc: '2.0', id, result: { protocolVersion: params.protocolVersion, agentCapabilities: { loadSession: true }, authMethods: [] } });
  if (method === 'session/new' || method === 'session/load') return send({ jsonrpc: '2.0', id, result: { sessionId: params.sessionId || 'effort-clear-session', configOptions: neonOptions } });
  if (method === 'session/set_config_option') {
    if (params.configId === 'model' && params.value === 'gemini-pro-orchestrator-neon') {
      return send({ jsonrpc: '2.0', id, result: { configOptions: orchestratorOptions } });
    }
    return send({ jsonrpc: '2.0', id, result: { configOptions: neonOptions } });
  }
});`);
    const adapter = new AcpxAdapter(
      { id: 'antigravity', name: 'Antigravity', command: process.execPath, args: [fixture], protocol: 'acp', cwd, env: {}, model: 'gemini-4-neon', reasoningEffort: 'high', permissionMode: 'deny-all', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false },
      { sessionKey: 'clear-effort-on-switch', onEvent() {} }
    );
    try {
      await adapter.start();
      expect(adapter.getCurrentReasoningEffort()).toBe('high');
      await adapter.setModel('gemini-pro-orchestrator-neon');
      expect(adapter.getCurrentModel()).toBe('gemini-pro-orchestrator-neon');
      expect(adapter.getCurrentReasoningEffort()).toBeUndefined();
    } finally {
      await adapter.stop({ discardSession: true });
    }
  });
});
