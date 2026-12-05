import { appendFileSync, readFileSync } from 'node:fs';
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin });
const send = message => process.stdout.write(`${JSON.stringify(message)}\n`);
const sessions = new Set();
const activeHeldTurns = new Map();
let currentModeId = 'agent';
const modeIds = (process.env.mock_mode_ids || 'agent,read-only,agent-full-access').split(',').map(s => s.trim()).filter(Boolean);
const rawModels = process.env.mock_acp_models_file
  ? readFileSync(process.env.mock_acp_models_file, 'utf8')
  : (process.env.mock_acp_models || '');
const advertisedModelIds = rawModels.split(/[,\r\n]+/).map(s => s.trim()).filter(Boolean);
let currentModelId = advertisedModelIds[0];
const modes = () => ({ currentModeId, availableModes: modeIds.map(id => ({ id, name: id })) });
const models = () => advertisedModelIds.length
  ? { currentModelId: currentModelId || advertisedModelIds[0], availableModels: advertisedModelIds.map(id => ({ modelId: id, name: id })) }
  : undefined;
const pending = new Map();
const request = (method, params) => new Promise(resolve => { const id = `mock-request-${Date.now()}`; pending.set(id, resolve); send({ jsonrpc: '2.0', id, method, params }); });

rl.on('line', async line => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  const { id, method, params = {} } = message;
  if (process.env.mock_request_log && method) appendFileSync(process.env.mock_request_log, JSON.stringify({ method, params }) + '\n');
  if (!method && pending.has(id)) { pending.get(id)(message.result); pending.delete(id); return; }
  if (method === 'initialize') {
    const steerMode = process.env.mock_acp_steering;
    const advertiseSteering = Boolean(steerMode && steerMode !== 'unadvertised');
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params.protocolVersion,
        agentCapabilities: { loadSession: true, promptCapabilities: { image: false, audio: false, embeddedContext: false } },
        authMethods: [],
        agentInfo: { name: 'AgentDock Mock ACP', version: '1.0.0' },
        ...(advertiseSteering ? { _meta: { steering: { supported: true } } } : {})
      }
    });
  }
  if (method === 'session/new') {
    const sessionId = `mock-${Date.now()}`; sessions.add(sessionId);
    const modelState = models();
    return send({ jsonrpc: '2.0', id, result: { sessionId, modes: modes(), ...(modelState ? { models: modelState } : {}) } });
  }
  if (method === 'session/load' || method === 'session/resume') {
    if (process.env.mock_acp_reject_unknown_load === '1' && !sessions.has(params.sessionId)) return send({ jsonrpc: '2.0', id, error: { code: -32602, message: `Resource not found: ${params.sessionId}` } });
    sessions.add(params.sessionId);
    const modelState = models();
    return send({ jsonrpc: '2.0', id, result: { modes: modes(), ...(modelState ? { models: modelState } : {}) } });
  }
  if (method === 'session/set_model') {
    if (typeof params.modelId === 'string' && params.modelId.trim()) currentModelId = params.modelId.trim();
    return send({ jsonrpc: '2.0', id, result: {} });
  }
  if (method === 'session/set_mode') {
    if (process.env.mock_reject_mode === '1') return send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Mode rejected' } });
    if (!modeIds.includes(params.modeId)) return send({ jsonrpc: '2.0', id, error: { code: -32602, message: `Mode ${params.modeId} is not available in this session` } });
    currentModeId = params.modeId;
    return send({ jsonrpc: '2.0', id, result: {} });
  }
  if (method === '_session/steering') {
    const steerMode = process.env.mock_acp_steering;
    if (!steerMode || steerMode === 'unsupported' || steerMode === 'unadvertised') {
      return send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: _session/steering' } });
    }
    const held = activeHeldTurns.get(params.sessionId);
    if (steerMode === 'idle' || !held) {
      if (params._meta?.steering?.idleBehavior === 'promptRequired') {
        return send({ jsonrpc: '2.0', id, result: { outcome: 'promptRequired', reason: 'noRunningTurn' } });
      }
      return send({ jsonrpc: '2.0', id, result: { outcome: 'startedNewTurn' } });
    }
    const steeredText = (params.prompt ?? []).map(p => p.text ?? '').join('');
    held.steered.push(steeredText);
    if (process.env.mock_acp_release_on_steer !== '0') held.release();
    return send({ jsonrpc: '2.0', id, result: { outcome: 'injected' } });
  }
  if (method === 'session/prompt') {
    const prompt = (params.prompt ?? []).map(p => p.text ?? '').join('');
    // 真 adapter（codex / claude）会在会话里推 session_info_update 给会话起名字。
    // 这里用环境变量模拟，好让「Agent 给的标题能不能一路走到 AgentDock」可测——
    // acpx 会把它落进会话记录，但不会放进运行时事件，所以链路只能这样验。
    if (process.env.mock_acp_session_title) {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'session_info_update', title: process.env.mock_acp_session_title } } });
    }
    if (prompt.trim().endsWith('inspect current model')) {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `model:${currentModelId ?? 'none'}` } } } });
      return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
    }
    if (prompt === 'inspect test environment') {
      const keys = ['AGENTDOCK_TEST_UPPER', 'AgentDock_Test_Mixed', 'agentdock_test_lower'];
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(Object.fromEntries(keys.map(key => [key, process.env[key]]))) } } } });
      return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
    }
    if (prompt.includes('crash')) process.exit(17);
    if (prompt.includes('permission')) {
      const decision = await request('session/request_permission', { sessionId: params.sessionId, toolCall: { title: 'Edit a file', kind: 'edit', status: 'pending', toolCallId: 'permission-tool', content: [], locations: [] }, options: [{ kind: 'allow_once', name: 'Allow', optionId: 'allow' }, { kind: 'reject_once', name: 'Deny', optionId: 'deny' }] });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Permission: ${decision.outcome.outcome}` } } } });
      return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
    }
    if (prompt.includes('active longer than timeout')) {
      for (let index = 1; index <= 3; index++) {
        await new Promise(resolve => setTimeout(resolve, 1_100));
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: `heartbeat ${index}` } } } });
      }
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'long task completed' } } } });
      return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
    }
    if (prompt.includes('hold-for-steer')) {
      const holdMs = Number(process.env.mock_acp_hold_prompt_ms || 3_000);
      const steered = [];
      let cancelled = false;
      let releaseFn = () => {};
      let timer;
      const done = new Promise(resolve => {
        releaseFn = () => {
          if (timer) clearTimeout(timer);
          resolve();
        };
        timer = setTimeout(resolve, Number.isFinite(holdMs) && holdMs > 0 ? holdMs : 3_000);
      });
      const held = {
        steered,
        release: releaseFn,
        cancel: () => { cancelled = true; releaseFn(); }
      };
      activeHeldTurns.set(params.sessionId, held);
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Holding turn for steering' } } } });
      await done;
      if (activeHeldTurns.get(params.sessionId) === held) activeHeldTurns.delete(params.sessionId);
      if (cancelled) {
        return send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } });
      }
      const suffix = steered.length ? ` | steered: ${steered.join(' ; ')}` : '';
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Mock reply: ${prompt}${suffix}` } } } });
      return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
    }
    const toolCallId = 'mock-tool-1';
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Considering the request' } } } });
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'tool_call', toolCallId, title: 'Inspect workspace', kind: 'read', status: 'in_progress', rawInput: { path: '.' }, content: [], locations: [] } } });
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', rawOutput: { files: [] }, content: [] } } });
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Mock reply: ${prompt}${process.env.mock_echo_mode === '1' ? ' mode=' + currentModeId : ''}` } } } });
    return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  }
  if (method === 'session/cancel') {
    const held = activeHeldTurns.get(params.sessionId);
    if (held) held.cancel();
    return;
  }
  if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unsupported method ${method}` } });
});
