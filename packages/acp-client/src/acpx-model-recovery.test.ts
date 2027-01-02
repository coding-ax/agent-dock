import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createRuntimeStore } from 'acpx/runtime';
import { AcpxAdapter, isModelUnavailableError, parseUnadvertisedModelFallback } from './index.js';

const dirs: string[] = [];
afterEach(async () => Promise.all(dirs.splice(0).map(path => rm(path, { recursive: true, force: true }))));

describe('acpx ACP model fallback & self-healing', () => {
  it('falls back to the agent default model instead of failing to start on an unadvertised model', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-bad-model-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs');
    const events: any[] = [];
    const adapter = new AcpxAdapter(
      { id: 'mock', name: 'Mock', command: process.execPath, args: [fixture], protocol: 'acp', cwd, env: {}, model: 'auto_model/does-not-exist', permissionMode: 'deny-all', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false },
      { onEvent: event => events.push(event) }
    );
    await expect(adapter.start()).resolves.toBeUndefined();
    const fallback = events.find(event => event.type === 'status' && event.data?.state === 'model_fallback');
    expect(fallback?.data).toMatchObject({ rejectedModel: 'auto_model/does-not-exist' });
    expect(fallback?.data?.message).toContain('auto_model/does-not-exist');
    await expect(adapter.send('still works')).resolves.toBeUndefined();
    await adapter.stop();
  });

  it('does not silently replace an explicit Codex model if the adapter still rejects it', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-codex-rejected-model-')); dirs.push(cwd);
    const events: any[] = [];
    const adapter = new AcpxAdapter({ id: 'codex', name: 'Codex', command: process.execPath, args: [resolve('tests/fixtures/mock-acp-agent.mjs')], protocol: 'acp', cwd, env: {}, model: 'gateway-selected', permissionMode: 'deny-all', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false }, { sessionKey: `codex-rejected-${crypto.randomUUID()}`, onEvent: event => events.push(event) });
    try {
      await expect(adapter.start()).rejects.toThrow();
      expect(events.some(event => event.data?.state === 'model_fallback')).toBe(false);
    } finally { await adapter.stop({ discardSession: true }); }
  });
});

describe('休眠 ACP 会话失效模型自愈（#27）', () => {
  it('parseUnadvertisedModelFallback 从 replay 错误中提取被拒模型并优先回退到同系列基础名', () => {
    const mapped = parseUnadvertisedModelFallback(
      new Error('Cannot replay saved model "sonnet[1m]": the ACP agent did not advertise that model. Available models: default, opus, sonnet, haiku.')
    );
    expect(mapped).toEqual({
      rejectedModel: 'sonnet[1m]',
      availableModels: ['default', 'opus', 'sonnet', 'haiku'],
      fallbackModel: 'sonnet'
    });

    const cleared = parseUnadvertisedModelFallback(
      new Error('Cannot replay saved model "legacy-removed": the ACP agent did not advertise that model. Available models: default, opus, sonnet, haiku.')
    );
    expect(cleared).toEqual({
      rejectedModel: 'legacy-removed',
      availableModels: ['default', 'opus', 'sonnet', 'haiku'],
      fallbackModel: undefined
    });
  });

  it('休眠会话唤醒后已保存的 sonnet[1m] 被 CLI 移除时，在 send() 阶段自动回退到 sonnet 并写清 acpx 持久化记录', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-dormant-model-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs');
    const modelsFile = join(cwd, 'advertised-models.txt');
    await writeFile(modelsFile, 'default,opus,sonnet[1m],sonnet,haiku', 'utf8');
    const sessionKey = `dormant-sonnet-${crypto.randomUUID()}`;

    const beforeUpgrade = new AcpxAdapter(
      {
        id: 'mock', name: 'Mock', command: process.execPath, args: [fixture],
        protocol: 'acp', cwd, env: { mock_acp_models_file: modelsFile },
        model: 'sonnet[1m]', permissionMode: 'deny-all', timeout: 15,
        capabilities: { pause: false, resume: true }, builtin: false
      },
      { sessionKey, onEvent() {} }
    );
    await beforeUpgrade.start();
    await beforeUpgrade.send('inspect current model');
    await beforeUpgrade.stop();

    const store = createRuntimeStore({ stateDir: join(cwd, '.agentdock', 'acpx') });
    expect((await store.load(sessionKey))?.acpx?.session_options?.model).toBe('sonnet[1m]');

    await writeFile(modelsFile, 'default,opus,sonnet,haiku', 'utf8');
    const eventsAfterUpgrade: any[] = [];
    const afterUpgrade = new AcpxAdapter(
      {
        id: 'mock', name: 'Mock', command: process.execPath, args: [fixture],
        protocol: 'acp', cwd, env: { mock_acp_models_file: modelsFile },
        model: 'sonnet[1m]', permissionMode: 'deny-all', timeout: 15,
        capabilities: { pause: false, resume: true }, builtin: false
      },
      { sessionKey, onEvent: event => eventsAfterUpgrade.push(event) }
    );
    await afterUpgrade.start();
    await afterUpgrade.send('inspect current model');
    await afterUpgrade.stop();

    const fallback = eventsAfterUpgrade.find(e => e.type === 'status' && e.data?.state === 'model_fallback');
    expect(fallback?.data).toMatchObject({
      rejectedModel: 'sonnet[1m]',
      fallbackModel: 'sonnet'
    });
    const reply = eventsAfterUpgrade.filter(e => e.type === 'text').map(e => e.data.text).join('');
    expect(reply).toContain('model:sonnet');
    expect((await store.load(sessionKey))?.acpx?.session_options?.model).toBe('sonnet');

    const eventsThird: any[] = [];
    const third = new AcpxAdapter(
      {
        id: 'mock', name: 'Mock', command: process.execPath, args: [fixture],
        protocol: 'acp', cwd, env: { mock_acp_models_file: modelsFile },
        model: 'sonnet', permissionMode: 'deny-all', timeout: 15,
        capabilities: { pause: false, resume: true }, builtin: false
      },
      { sessionKey, onEvent: event => eventsThird.push(event) }
    );
    await third.start();
    await third.send('inspect current model');
    await third.stop();
    expect(eventsThird.some(e => e.type === 'status' && e.data?.state === 'model_fallback')).toBe(false);
    expect(eventsThird.filter(e => e.type === 'text').map(e => e.data.text).join('')).toContain('model:sonnet');
  });

  it('休眠会话旧模型无同系列替代时，自动清掉持久化模型并退回 Agent 默认模型', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-dormant-clear-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs');
    const modelsFile = join(cwd, 'advertised-models.txt');
    await writeFile(modelsFile, 'default,legacy-preview-x,opus', 'utf8');
    const sessionKey = `dormant-clear-${crypto.randomUUID()}`;

    const first = new AcpxAdapter(
      {
        id: 'mock', name: 'Mock', command: process.execPath, args: [fixture],
        protocol: 'acp', cwd, env: { mock_acp_models_file: modelsFile },
        model: 'legacy-preview-x', permissionMode: 'deny-all', timeout: 15,
        capabilities: { pause: false, resume: true }, builtin: false
      },
      { sessionKey, onEvent() {} }
    );
    await first.start();
    await first.send('inspect current model');
    await first.stop();

    await writeFile(modelsFile, 'default,opus,sonnet', 'utf8');
    const events: any[] = [];
    const second = new AcpxAdapter(
      {
        id: 'mock', name: 'Mock', command: process.execPath, args: [fixture],
        protocol: 'acp', cwd, env: { mock_acp_models_file: modelsFile },
        model: 'legacy-preview-x', permissionMode: 'deny-all', timeout: 15,
        capabilities: { pause: false, resume: true }, builtin: false
      },
      { sessionKey, onEvent: event => events.push(event) }
    );
    await second.start();
    await second.send('inspect current model');
    await second.stop();

    const fallback = events.find(e => e.type === 'status' && e.data?.state === 'model_fallback');
    expect(fallback?.data).toMatchObject({
      rejectedModel: 'legacy-preview-x',
      fallbackModel: null
    });
    expect(events.filter(e => e.type === 'text').map(e => e.data.text).join('')).toContain('model:default');

    const store = createRuntimeStore({ stateDir: join(cwd, '.agentdock', 'acpx') });
    expect((await store.load(sessionKey))?.acpx?.session_options?.model).toBeUndefined();
  });
});

describe('网关 403 / 不可用模型识别与自动回退（Issue #150）', () => {
  it('精准识别网关 403 模型不可用与 config option 错误，严格排除 401/429/额度/地区/账号/网络错误', () => {
    const issue150Err = new Error(
      'Failed session/set_config_option for model "ep-20261105140024-gtp8b": API error: 403 The requested model \'ep-20261105140024-gtp8b\' is not available for this API key, or the model name is invalid. Check the models available to you and try again · model not changed (ACP -32603, adapter reported "Internal error")'
    );
    expect(isModelUnavailableError(issue150Err)).toBe(true);
    expect(parseUnadvertisedModelFallback(issue150Err)).toEqual({
      rejectedModel: 'ep-20261105140024-gtp8b',
      availableModels: [],
      fallbackModel: undefined
    });

    const litellmKeyRestriction = new Error(
      "API error: 403 Forbidden: key not allowed to access model. This key can only access models=['DeepSeek-V4.1-Flash-1214']. Tried to access ep-20261105140024-gtp8b"
    );
    expect(isModelUnavailableError(litellmKeyRestriction)).toBe(true);
    expect(parseUnadvertisedModelFallback(litellmKeyRestriction)).toEqual({
      rejectedModel: 'ep-20261105140024-gtp8b',
      availableModels: ['DeepSeek-V4.1-Flash-1214'],
      fallbackModel: 'DeepSeek-V4.1-Flash-1214'
    });

    const acpxInvalidOption = new Error('[error] RUNTIME: Invalid value for config option model: ep-20261105140024-gtp8b');
    expect(isModelUnavailableError(acpxInvalidOption)).toBe(true);
    expect(parseUnadvertisedModelFallback(acpxInvalidOption).rejectedModel).toBe('ep-20261105140024-gtp8b');

    expect(isModelUnavailableError(new Error('API error: 404 not_found_error: model: ep-old'))).toBe(true);
    expect(isModelUnavailableError(new Error('API error: 404 model_not_found: ep-old'))).toBe(true);
    expect(isModelUnavailableError(new Error('API error: 403 This model is not supported'))).toBe(true);
    expect(isModelUnavailableError(new Error('API error: 400 invalid model: ep-old'))).toBe(true);
    expect(isModelUnavailableError(new Error("API error: 403 You do not have access to model 'claude-3-opus'"))).toBe(true);
    expect(isModelUnavailableError(new Error('API error: 403 No channel available for model ep-old'))).toBe(true);

    const nonModelErrors = [
      'API error: 401 Unauthorized: invalid x-api-key',
      'API error: 403 invalid_api_key',
      'API error: 403 invalid_grant: Token has been expired or revoked',
      'API error: 403 invalid_grant: model access failed',
      'API error: 403 API key is expired',
      'API error: 429 Too Many Requests: rate_limit_exceeded',
      'API error: 403 insufficient_quota: credit balance is too low',
      'API error: 402 Payment Required: billing issue',
      'API error: 403 Request not allowed: country, region, or territory not supported',
      'API error: 400 User location is not supported for the API use',
      'API error: 403 Model access blocked: User location is not supported',
      "API error: 403 Model 'gemini-2.5-pro' is not available: User location is not supported",
      'API error: 403 This model is not available in your country or region',
      'API error: 403 Account is suspended',
      'API error: 403 Organization has been disabled',
      'API error: 403 Forbidden',
      'fetch failed: ECONNREFUSED 127.0.0.1:4219'
    ];
    for (const msg of nonModelErrors) {
      expect(isModelUnavailableError(new Error(msg)), `should NOT treat as model error: ${msg}`).toBe(false);
    }
  });

  it('新建 claude 会话命中网关 403 模型不可用时自动清空失效模型并成功建连，而非锁死在 403 循环', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-403-model-recovery-')); dirs.push(cwd);
    const fixture = join(cwd, 'claude-agent-acp-gateway-mock.mjs');
    await writeFile(fixture, `import readline from 'node:readline';
const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n');
let currentModel = 'DeepSeek-V4.1-Flash-1214';
const makeOptions = () => [{
  id: 'model',
  category: 'model',
  type: 'select',
  name: 'Model',
  currentValue: currentModel,
  options: [{ value: 'DeepSeek-V4.1-Flash-1214', name: 'DeepSeek-V4.1-Flash-1214' }]
}];
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params = {} } = JSON.parse(line);
  if (method === 'initialize') {
    return send({ jsonrpc: '2.0', id, result: { protocolVersion: params.protocolVersion, agentCapabilities: { loadSession: true }, authMethods: [] } });
  }
  if (method === 'session/new') {
    return send({ jsonrpc: '2.0', id, result: { sessionId: 'ses-gw', configOptions: makeOptions(), modes: { currentModeId: 'bypassPermissions', availableModes: [{ id: 'bypassPermissions', name: 'bypassPermissions' }, { id: 'default', name: 'default' }] } } });
  }
  if (method === 'session/set_mode') {
    return send({ jsonrpc: '2.0', id, result: {} });
  }
  if (method === 'session/set_config_option') {
    if (params.configId === 'model' && params.value === 'ep-20261105140024-gtp8b') {
      return send({
        jsonrpc: '2.0',
        id,
        error: {
          code: -32603,
          message: 'Internal error',
          data: { details: "API error: 403 The requested model 'ep-20261105140024-gtp8b' is not available for this API key, or the model name is invalid. Check the models available to you and try again · model not changed" }
        }
      });
    }
    if (params.configId === 'model') currentModel = params.value;
    return send({ jsonrpc: '2.0', id, result: { configOptions: makeOptions() } });
  }
  if (method === 'session/prompt') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok:' + currentModel } } } });
    return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  }
});`, 'utf8');

    const events: any[] = [];
    const adapter = new AcpxAdapter(
      {
        id: 'claude',
        name: 'Claude Code',
        command: process.execPath,
        args: [fixture],
        protocol: 'acp',
        cwd,
        env: {},
        model: 'ep-20261105140024-gtp8b',
        permissionMode: 'full-trust',
        timeout: 15,
        capabilities: { pause: false, resume: true },
        builtin: true
      },
      { sessionKey: `claude-403-${crypto.randomUUID()}`, onEvent: event => events.push(event) }
    );
    try {
      await expect(adapter.start()).resolves.toBeUndefined();
      const fallback = events.find(e => e.type === 'status' && e.data?.state === 'model_fallback');
      expect(fallback?.data).toMatchObject({
        rejectedModel: 'ep-20261105140024-gtp8b',
        fallbackModel: null
      });
      expect(String(fallback?.data?.detail ?? '')).toMatch(/403.*not available for this API key/i);
      await expect(adapter.send('hi')).resolves.toBeUndefined();
      expect(events.filter(e => e.type === 'text').map(e => e.data.text).join('')).toContain('ok:DeepSeek-V4.1-Flash-1214');
    } finally {
      await adapter.stop({ discardSession: true });
    }
  });

  it('地区封禁类 403 不会误触发 model_fallback 回退', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-403-region-')); dirs.push(cwd);
    const fixture = join(cwd, 'claude-agent-acp-region-403-mock.mjs');
    await writeFile(fixture, `import readline from 'node:readline';
const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params = {} } = JSON.parse(line);
  if (method === 'initialize') {
    return send({ jsonrpc: '2.0', id, result: { protocolVersion: params.protocolVersion, agentCapabilities: {}, authMethods: [] } });
  }
  if (method === 'session/new') {
    return send({ jsonrpc: '2.0', id, result: { sessionId: 'ses-region', configOptions: [{ id: 'model', category: 'model', type: 'select', name: 'Model', currentValue: 'sonnet', options: [{ value: 'sonnet', name: 'Sonnet' }] }] } });
  }
  if (method === 'session/set_mode') {
    return send({ jsonrpc: '2.0', id, result: {} });
  }
  if (method === 'session/set_config_option') {
    return send({
      jsonrpc: '2.0',
      id,
      error: {
        code: -32603,
        message: 'Internal error',
        data: { details: 'API error: 403 Request not allowed: country, region, or territory not supported' }
      }
    });
  }
});`, 'utf8');

    const events: any[] = [];
    const adapter = new AcpxAdapter(
      {
        id: 'claude',
        name: 'Claude Code',
        command: process.execPath,
        args: [fixture],
        protocol: 'acp',
        cwd,
        env: {},
        model: 'sonnet-x',
        permissionMode: 'full-trust',
        timeout: 15,
        capabilities: { pause: false, resume: true },
        builtin: true
      },
      { sessionKey: `claude-region-403-${crypto.randomUUID()}`, onEvent: event => events.push(event) }
    );
    try {
      await expect(adapter.start()).rejects.toThrow(/region|territory|403/i);
      expect(events.some(e => e.type === 'status' && e.data?.state === 'model_fallback')).toBe(false);
    } finally {
      await adapter.stop({ discardSession: true });
    }
  });
});

describe('Antigravity 空模型目录降级防护（不误清模型与思考深度）', () => {
  it('首次启动降级仅返回 mode 时重试一次并保留原模型与思考深度，不触发 model_fallback', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-agy-degraded-retry-')); dirs.push(cwd);
    const fixture = join(cwd, 'mock-agy-degraded-once.mjs');
    const counterFile = join(cwd, 'spawn-count.txt');
    await writeFile(fixture, `import { readFileSync, writeFileSync } from 'node:fs';
import readline from 'node:readline';
const counterFile = ${JSON.stringify(counterFile)};
let count = 0;
try { count = Number(readFileSync(counterFile, 'utf8')) || 0; } catch {}
count += 1;
writeFileSync(counterFile, String(count), 'utf8');
const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n');
let currentModel = 'gemini-4-neon';
let currentEffort = 'medium';
const fullOptions = () => ([
  { id: 'model', category: 'model', type: 'select', name: 'Model', currentValue: currentModel, options: [{ value: 'gemini-4-neon', name: 'Gemini Neon' }, { value: 'gemini-helium', name: 'Gemini Helium' }] },
  { id: 'thought_level', category: 'thought_level', type: 'select', name: 'Thinking Level', currentValue: currentEffort, options: [{ value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }] },
  { id: 'mode', category: 'mode', type: 'select', name: 'Mode', currentValue: 'default', options: [{ value: 'default', name: 'Default' }, { value: 'auto', name: 'Auto' }] }
]);
const degradedOptions = () => ([
  { id: 'mode', category: 'mode', type: 'select', name: 'Mode', currentValue: 'default', options: [{ value: 'default', name: 'Default' }, { value: 'plan', name: 'Plan' }] }
]);
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params = {} } = JSON.parse(line);
  if (method === 'initialize') {
    return send({ jsonrpc: '2.0', id, result: { protocolVersion: params.protocolVersion, agentCapabilities: { loadSession: true }, authMethods: [] } });
  }
  if (method === 'session/new') {
    return send({ jsonrpc: '2.0', id, result: { sessionId: 'agy-ses-' + count, configOptions: count === 1 ? degradedOptions() : fullOptions() } });
  }
  if (method === 'session/set_config_option') {
    if (params.configId === 'model') currentModel = params.value;
    if (params.configId === 'thought_level') currentEffort = params.value;
    return send({ jsonrpc: '2.0', id, result: { configOptions: fullOptions() } });
  }
  if (method === 'session/prompt') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: currentModel + '/' + currentEffort } } } });
    return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  }
});`, 'utf8');

    const events: any[] = [];
    const adapter = new AcpxAdapter(
      {
        id: 'antigravity',
        name: 'Google Antigravity',
        command: process.execPath,
        args: [fixture],
        protocol: 'acp',
        cwd,
        env: {},
        model: 'gemini-helium',
        reasoningEffort: 'high',
        permissionMode: 'full-trust',
        timeout: 15,
        capabilities: { pause: false, resume: true },
        builtin: true
      },
      { sessionKey: `agy-degraded-retry-${crypto.randomUUID()}`, onEvent: event => events.push(event) }
    );
    try {
      await adapter.start();
      await adapter.send('check');
      expect(events.some(e => e.type === 'status' && e.data?.state === 'model_fallback')).toBe(false);
      expect(events.some(e => e.type === 'status' && e.data?.state === 'reasoning_effort_fallback')).toBe(false);
      expect(adapter.getCurrentModel()).toBe('gemini-helium');
      expect(adapter.getCurrentReasoningEffort()).toBe('high');
      expect(events.filter(e => e.type === 'text').map(e => e.data.text).join('')).toContain('gemini-helium/high');
    } finally {
      await adapter.stop({ discardSession: true });
    }
  });

  it('连续两次降级仅返回 mode 时明确报错且绝不触发 model_fallback 洗空原模型', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-agy-degraded-always-')); dirs.push(cwd);
    const fixture = join(cwd, 'mock-agy-degraded-always.mjs');
    await writeFile(fixture, `import readline from 'node:readline';
const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params = {} } = JSON.parse(line);
  if (method === 'initialize') {
    return send({ jsonrpc: '2.0', id, result: { protocolVersion: params.protocolVersion, agentCapabilities: { loadSession: true }, authMethods: [] } });
  }
  if (method === 'session/new') {
    return send({ jsonrpc: '2.0', id, result: { sessionId: 'agy-degraded', configOptions: [{ id: 'mode', category: 'mode', type: 'select', name: 'Mode', currentValue: 'default', options: [{ value: 'default', name: 'Default' }] }] } });
  }
});`, 'utf8');

    const events: any[] = [];
    const adapter = new AcpxAdapter(
      {
        id: 'antigravity',
        name: 'Google Antigravity',
        command: process.execPath,
        args: [fixture],
        protocol: 'acp',
        cwd,
        env: {},
        model: 'gemini-helium',
        reasoningEffort: 'high',
        permissionMode: 'full-trust',
        timeout: 15,
        capabilities: { pause: false, resume: true },
        builtin: true
      },
      { sessionKey: `agy-degraded-always-${crypto.randomUUID()}`, onEvent: event => events.push(event) }
    );
    try {
      await expect(adapter.start()).rejects.toThrow(/未能加载远端模型目录/);
      expect(events.some(e => e.type === 'status' && e.data?.state === 'model_fallback')).toBe(false);
      expect(adapter.getCurrentModel()).toBe('gemini-helium');
      expect(adapter.getCurrentReasoningEffort()).toBe('high');
    } finally {
      await adapter.stop({ discardSession: true });
    }
  });

  it('休眠 Antigravity 会话磁盘记录残缺（仅含 mode）时，唤醒不得误触发 reasoning_effort_fallback 洗空思考深度', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-agy-corrupt-record-')); dirs.push(cwd);
    const fixture = join(cwd, 'mock-agy-resume.mjs');
    await writeFile(fixture, `import readline from 'node:readline';
const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n');
const fullOptions = [
  { id: 'model', category: 'model', type: 'select', name: 'Model', currentValue: 'gemini-helium', options: [{ value: 'gemini-helium', name: 'Gemini Helium' }] },
  { id: 'thought_level', category: 'thought_level', type: 'select', name: 'Thinking Level', currentValue: 'high', options: [{ value: 'high', name: 'High' }] },
  { id: 'mode', category: 'mode', type: 'select', name: 'Mode', currentValue: 'default', options: [{ value: 'default', name: 'Default' }] }
];
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params = {} } = JSON.parse(line);
  if (method === 'initialize') {
    return send({ jsonrpc: '2.0', id, result: { protocolVersion: params.protocolVersion, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } }, authMethods: [] } });
  }
  if (method === 'session/new') {
    return send({ jsonrpc: '2.0', id, result: { sessionId: 'agy-persisted', configOptions: fullOptions } });
  }
  if (method === 'session/resume' || method === 'session/load') {
    return send({ jsonrpc: '2.0', id, result: { configOptions: fullOptions } });
  }
  if (method === 'session/set_config_option') {
    return send({ jsonrpc: '2.0', id, result: { configOptions: fullOptions } });
  }
  if (method === 'session/prompt') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } });
    return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  }
});`, 'utf8');

    const sessionKey = `agy-corrupt-${crypto.randomUUID()}`;
    const agentConfig = {
      id: 'antigravity',
      name: 'Google Antigravity',
      command: process.execPath,
      args: [fixture],
      protocol: 'acp' as const,
      cwd,
      env: {},
      model: 'gemini-helium',
      reasoningEffort: 'high',
      permissionMode: 'full-trust' as const,
      timeout: 15,
      capabilities: { pause: false, resume: true },
      builtin: true
    };
    const first = new AcpxAdapter({ ...agentConfig }, { sessionKey, onEvent() {} });
    await first.start();
    await first.send('hi');
    await first.stop();

    // 模拟上次降级唤醒把持久化记录覆盖为仅含 mode 的残缺 config_options
    const store = createRuntimeStore({ stateDir: join(cwd, '.agentdock', 'acpx') });
    const record = await store.load(sessionKey);
    expect(record).toBeTruthy();
    record!.acpx = {
      ...record!.acpx,
      config_options: [{ id: 'mode', category: 'mode', type: 'select', name: 'Mode', currentValue: 'default', options: [{ value: 'default', name: 'Default' }] }] as any
    };
    delete (record!.acpx as any).current_model_id;
    delete (record!.acpx as any).available_models;
    delete (record!.acpx as any).desired_config_options;
    await store.save(record!);

    const wakeEvents: any[] = [];
    const second = new AcpxAdapter({ ...agentConfig }, { sessionKey, onEvent: event => wakeEvents.push(event) });
    try {
      await second.start();
      expect(wakeEvents.some(e => e.type === 'status' && e.data?.state === 'reasoning_effort_fallback')).toBe(false);
      expect(second.getCurrentReasoningEffort()).toBe('high');
      await second.send('after-recover');
      expect(second.getConfigOptions()?.some(option => option.id === 'model')).toBe(true);
    } finally {
      await second.stop({ discardSession: true });
    }
  });
});
