#!/usr/bin/env node
/**
 * Unified programmable Fake ACP Agent for AgentDock Release Verification Suite (L2-A / L2-B / L3-B).
 *
 * Speaks real NDJSON-RPC 2.0 over stdin/stdout and supports:
 * - Scenario JSON via SCRIPTED_ACP_SCENARIO (file path) or SCRIPTED_ACP_SCENARIO_JSON (inline JSON)
 * - Runtime control trigger NDJSON file via SCRIPTED_ACP_TRIGGER_FILE (for idle async frames & turn release)
 * - Full wire trace recording via SCRIPTED_ACP_WIRE_TRACE (for assertions & failure diagnostic archiving)
 * - Child PID recording via SCRIPTED_ACP_PID_FILE (for zero-zombie-process verification)
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import readline from 'node:readline';

function loadScenario() {
  if (process.env.SCRIPTED_ACP_SCENARIO && existsSync(process.env.SCRIPTED_ACP_SCENARIO)) {
    return JSON.parse(readFileSync(process.env.SCRIPTED_ACP_SCENARIO, 'utf8'));
  }
  if (process.env.SCRIPTED_ACP_SCENARIO_JSON) {
    return JSON.parse(process.env.SCRIPTED_ACP_SCENARIO_JSON);
  }
  return {};
}

const scenario = loadScenario();
const wireTracePath = process.env.SCRIPTED_ACP_WIRE_TRACE || scenario.wireTracePath;
const pidFilePath = process.env.SCRIPTED_ACP_PID_FILE || scenario.pidFilePath;
const triggerFilePath = process.env.SCRIPTED_ACP_TRIGGER_FILE || scenario.triggerFilePath;
const sessionStateFile = process.env.SCRIPTED_ACP_SESSION_STATE_FILE || scenario.sessionStateFile;

if (pidFilePath) {
  try {
    appendFileSync(pidFilePath, `${process.pid}\n`, 'utf8');
  } catch { /* ignore */ }
}

function recordWire(dir, msg) {
  if (!wireTracePath) return;
  try {
    appendFileSync(wireTracePath, `${JSON.stringify({ ts: new Date().toISOString(), dir, pid: process.pid, msg })}\n`, 'utf8');
  } catch { /* ignore */ }
}

function send(msg) {
  recordWire('out', msg);
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendRaw(line) {
  recordWire('out', { __raw: line });
  process.stdout.write(`${line}\n`);
}

function loadKnownSessions() {
  const set = new Set(Array.isArray(scenario.knownSessionIds) ? scenario.knownSessionIds : []);
  if (sessionStateFile && existsSync(sessionStateFile)) {
    try {
      const saved = JSON.parse(readFileSync(sessionStateFile, 'utf8'));
      if (Array.isArray(saved.sessions)) {
        for (const s of saved.sessions) set.add(s);
      }
    } catch { /* ignore */ }
  }
  return set;
}

function persistKnownSessions(set) {
  if (!sessionStateFile) return;
  try {
    writeFileSync(sessionStateFile, JSON.stringify({ sessions: [...set] }), 'utf8');
  } catch { /* ignore */ }
}

const knownSessions = loadKnownSessions();
const pendingClientRequests = new Map();
const heldTurns = new Map(); // sessionId -> { steered: string[], release: (extraText?) => void, cancel: () => void }
let reqCounter = 0;
let turnCounter = 0;
let sessionCounter = 0;
let lastActiveSessionId = null;

let currentModeId = scenario.modes?.currentModeId ?? 'agent';
const availableModeIds = Array.isArray(scenario.modes?.availableModes)
  ? scenario.modes.availableModes.map(m => (typeof m === 'string' ? m : m.id))
  : ['agent', 'read-only', 'agent-full-access', 'default', 'bypassPermissions'];

let currentModelId = scenario.models?.currentModelId;
const readAvailableModels = () => {
  if (scenario.modelsFile && existsSync(scenario.modelsFile)) {
    return readFileSync(scenario.modelsFile, 'utf8').split(/[,\r\n]+/).map(s => s.trim()).filter(Boolean);
  }
  if (Array.isArray(scenario.models?.availableModels)) {
    return scenario.models.availableModels.map(m => (typeof m === 'string' ? m : m.modelId));
  }
  return [];
};

const configOptionsState = Array.isArray(scenario.configOptions)
  ? structuredClone(scenario.configOptions)
  : null;

const getModesPayload = () => ({
  currentModeId,
  availableModes: availableModeIds.map(id => ({ id, name: id }))
});

const getModelsPayload = () => {
  const list = readAvailableModels();
  if (!list.length) return undefined;
  return {
    currentModelId: currentModelId || list[0],
    availableModels: list.map(id => ({ modelId: id, name: id }))
  };
};

const sendClientRequest = (method, params) => new Promise(resolve => {
  const id = `scripted-req-${process.pid}-${++reqCounter}`;
  pendingClientRequests.set(id, resolve);
  send({ jsonrpc: '2.0', id, method, params });
});

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function resolveTurnSpec(promptText, index) {
  const turns = Array.isArray(scenario.turns) ? scenario.turns : [];
  for (const spec of turns) {
    if (spec.match && promptText.includes(spec.match)) return spec;
    if (spec.matchRegex && new RegExp(spec.matchRegex).test(promptText)) return spec;
  }
  if (turns[index] && !turns[index].match && !turns[index].matchRegex) {
    return turns[index];
  }
  return scenario.defaultTurn ?? {};
}

function renderTemplate(template, ctx) {
  return String(template)
    .replaceAll('{{prompt}}', ctx.prompt)
    .replaceAll('{{sessionId}}', ctx.sessionId)
    .replaceAll('{{model}}', ctx.model ?? 'default')
    .replaceAll('{{mode}}', ctx.mode ?? 'agent')
    .replaceAll('{{steered}}', ctx.steered.join(' ; '))
    .replaceAll('{{turnIndex}}', String(ctx.turnIndex));
}

// Poll trigger file so tests can inject idle async updates or release held turns
let triggerLinesProcessed = 0;
let triggerTimer;
if (triggerFilePath) {
  triggerTimer = setInterval(() => {
    if (!existsSync(triggerFilePath)) return;
    let lines;
    try {
      lines = readFileSync(triggerFilePath, 'utf8').split(/\r?\n/).filter(Boolean);
    } catch {
      return;
    }
    while (triggerLinesProcessed < lines.length) {
      const rawLine = lines[triggerLinesProcessed++];
      let cmd;
      try { cmd = JSON.parse(rawLine); } catch { continue; }
      if (cmd.action === 'emit_update') {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: cmd.sessionId ?? lastActiveSessionId ?? 'scripted-session-1',
            update: cmd.update
          }
        });
      } else if (cmd.action === 'emit_raw') {
        sendRaw(String(cmd.line ?? ''));
      } else if (cmd.action === 'release_turn') {
        const target = cmd.sessionId ? heldTurns.get(cmd.sessionId) : [...heldTurns.values()][0];
        if (target) target.release(cmd.text);
      } else if (cmd.action === 'exit') {
        process.exit(typeof cmd.code === 'number' ? cmd.code : 0);
      }
    }
  }, 35);
  triggerTimer.unref?.();
}

const hangMethods = new Set(Array.isArray(scenario.hangMethods) ? scenario.hangMethods : []);
const errorMethods = scenario.errorMethods && typeof scenario.errorMethods === 'object' ? scenario.errorMethods : {};

if (Array.isArray(scenario.noiseBeforeInit)) {
  for (const line of scenario.noiseBeforeInit) sendRaw(line);
}

const rl = readline.createInterface({ input: process.stdin });

rl.on('close', () => {
  if (triggerTimer) clearInterval(triggerTimer);
  const delayMs = Number(scenario.stdinCloseDelayMs ?? 0);
  if (delayMs > 0) {
    setTimeout(() => {
      if (scenario.stdinCloseMarkerFile) {
        try { writeFileSync(scenario.stdinCloseMarkerFile, `flushed:${process.pid}`, 'utf8'); } catch { /* ignore */ }
      }
      process.exit(0);
    }, delayMs);
  }
});

rl.on('line', async line => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  recordWire('in', msg);

  const { id, method, params = {} } = msg;

  // Response to an agent-initiated client request (e.g. session/request_permission)
  if (!method && pendingClientRequests.has(id)) {
    const resolve = pendingClientRequests.get(id);
    pendingClientRequests.delete(id);
    resolve(msg.result);
    return;
  }

  if (!method) return;

  if (hangMethods.has(method)) {
    // Intentionally stall forever to verify timeout & child process cleanup
    return;
  }

  if (errorMethods[method]) {
    const err = errorMethods[method];
    return send({
      jsonrpc: '2.0',
      id,
      error: {
        code: err.code ?? -32603,
        message: err.message ?? `Injected error for ${method}`,
        ...(err.data !== undefined ? { data: err.data } : {})
      }
    });
  }

  if (method === 'initialize') {
    const steering = scenario.capabilities?.steering;
    const advertiseSteering = Boolean(steering && steering !== 'unadvertised');
    const antigravitySteering = Boolean(scenario.capabilities?.antigravitySteering);
    const agentCaps = {
      loadSession: scenario.capabilities?.loadSession ?? true,
      ...(scenario.capabilities?.listSessions ? { sessionCapabilities: { list: {} } } : {}),
      promptCapabilities: { image: false, audio: false, embeddedContext: false },
      ...(antigravitySteering ? { _meta: { antigravity: { enabled: true } } } : {})
    };
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params.protocolVersion,
        agentCapabilities: agentCaps,
        authMethods: [],
        agentInfo: scenario.agentInfo ?? (antigravitySteering
          ? { name: 'antigravity', version: 'agy_acp_server_1.5.25' }
          : { name: 'AgentDock Scripted ACP', version: '1.0.0' }),
        ...(advertiseSteering ? { _meta: { steering: { supported: true } } } : {})
      }
    });
  }

  if (method === 'session/list') {
    const sessions = Array.isArray(scenario.listedSessions) ? scenario.listedSessions : [];
    return send({ jsonrpc: '2.0', id, result: { sessions } });
  }

  if (method === 'session/new') {
    const sessionId = scenario.sessionIdPrefix
      ? `${scenario.sessionIdPrefix}-${++sessionCounter}`
      : `scripted-${process.pid}-${++sessionCounter}`;
    knownSessions.add(sessionId);
    persistKnownSessions(knownSessions);
    lastActiveSessionId = sessionId;
    const models = getModelsPayload();
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId,
        modes: getModesPayload(),
        ...(models ? { models } : {}),
        ...(configOptionsState ? { configOptions: configOptionsState } : {})
      }
    });
  }

  if (method === 'session/load' || method === 'session/resume') {
    const sid = params.sessionId;
    if (scenario.rejectUnknownLoad && !knownSessions.has(sid)) {
      return send({
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: `Resource not found: ${sid}` }
      });
    }
    if (scenario.loadReplayEvents && Array.isArray(scenario.loadReplayEvents[sid])) {
      for (const update of scenario.loadReplayEvents[sid]) {
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update } });
      }
    }
    knownSessions.add(sid);
    persistKnownSessions(knownSessions);
    lastActiveSessionId = sid;
    const models = getModelsPayload();
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        modes: getModesPayload(),
        ...(models ? { models } : {}),
        ...(configOptionsState ? { configOptions: configOptionsState } : {})
      }
    });
  }

  if (method === 'session/set_mode') {
    if (!availableModeIds.includes(params.modeId)) {
      return send({ jsonrpc: '2.0', id, error: { code: -32602, message: `Mode ${params.modeId} is not available` } });
    }
    currentModeId = params.modeId;
    return send({ jsonrpc: '2.0', id, result: {} });
  }

  if (method === 'session/set_model') {
    const rejectModels = scenario.rejectModels && typeof scenario.rejectModels === 'object' ? scenario.rejectModels : {};
    if (rejectModels[params.modelId]) {
      const err = rejectModels[params.modelId];
      return send({ jsonrpc: '2.0', id, error: { code: err.code ?? -32603, message: err.message ?? 'Model rejected', ...(err.data ? { data: err.data } : {}) } });
    }
    if (typeof params.modelId === 'string' && params.modelId.trim()) currentModelId = params.modelId.trim();
    return send({ jsonrpc: '2.0', id, result: {} });
  }

  if (method === 'session/set_config_option') {
    const rejectConfig = scenario.rejectConfigValues?.[params.configId]?.[params.value];
    if (rejectConfig) {
      return send({
        jsonrpc: '2.0',
        id,
        error: {
          code: rejectConfig.code ?? -32603,
          message: rejectConfig.message ?? 'Invalid config option',
          ...(rejectConfig.data ? { data: rejectConfig.data } : {})
        }
      });
    }
    if (configOptionsState) {
      const opt = configOptionsState.find(o => o.id === params.configId);
      if (opt) opt.currentValue = params.value;
    }
    if (params.configId === 'model') currentModelId = params.value;
    return send({ jsonrpc: '2.0', id, result: { ...(configOptionsState ? { configOptions: configOptionsState } : {}) } });
  }

  if (method === '_session/steering') {
    const mode = scenario.capabilities?.steering;
    if (!mode || mode === 'unsupported' || mode === 'unadvertised') {
      return send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: _session/steering' } });
    }
    const held = heldTurns.get(params.sessionId);
    if (mode === 'idle' || !held) {
      if (params._meta?.steering?.idleBehavior === 'promptRequired') {
        return send({ jsonrpc: '2.0', id, result: { outcome: 'promptRequired', reason: 'noRunningTurn' } });
      }
      return send({ jsonrpc: '2.0', id, result: { outcome: 'startedNewTurn' } });
    }
    if (mode === 'non_injected') {
      return send({ jsonrpc: '2.0', id, result: { outcome: 'rejected', reason: 'busy' } });
    }
    const text = (params.prompt ?? []).map(p => p.text ?? '').join('');
    held.steered.push(text);
    if (scenario.releaseOnSteer !== false) held.release();
    return send({ jsonrpc: '2.0', id, result: { outcome: 'injected' } });
  }

  if (method === 'session/cancel') {
    const held = heldTurns.get(params.sessionId);
    if (held) held.cancel();
    return;
  }

  if (method === 'session/prompt') {
    const sessionId = params.sessionId;
    lastActiveSessionId = sessionId;
    const promptText = (params.prompt ?? []).map(p => p.text ?? '').join('');

    // Antigravity concurrent prompt steering path: second concurrent session/prompt while first is held
    if (scenario.capabilities?.antigravitySteering && heldTurns.has(sessionId)) {
      const held = heldTurns.get(sessionId);
      held.steered.push(promptText);
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ` steered:${promptText}` } } }
      });
      held.release();
      return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
    }

    const thisTurnIndex = turnCounter++;
    const spec = resolveTurnSpec(promptText, thisTurnIndex);

    if (spec.error) {
      return send({
        jsonrpc: '2.0',
        id,
        error: {
          code: spec.error.code ?? -32603,
          message: spec.error.message ?? 'Injected prompt error',
          ...(spec.error.data !== undefined ? { data: spec.error.data } : {})
        }
      });
    }

    if (Array.isArray(spec.stdoutNoise)) {
      for (const noise of spec.stdoutNoise) sendRaw(noise);
    }
    if (spec.truncatedFrame) {
      sendRaw('{"jsonrpc":"2.0","method":"session/update","params":{"partial":');
    }

    if (Array.isArray(spec.updates)) {
      for (const item of spec.updates) {
        if (item.delayMs) await sleep(item.delayMs);
        let updatePayload = item.update ?? item;
        if (item.largePayloadBytes) {
          const big = 'X'.repeat(Number(item.largePayloadBytes));
          updatePayload = {
            ...updatePayload,
            rawOutput: big
          };
        }
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: updatePayload } });
      }
    }

    if (spec.exitCode !== undefined) {
      process.exit(Number(spec.exitCode));
    }
    if (spec.killSelfSignal) {
      process.kill(process.pid, spec.killSelfSignal);
      return;
    }

    if (spec.requestPermission) {
      const p = spec.requestPermission;
      const decision = await sendClientRequest('session/request_permission', {
        sessionId,
        toolCall: {
          toolCallId: p.toolCallId ?? 'scripted-perm-1',
          title: p.title ?? 'Execute sensitive action',
          kind: p.kind ?? 'edit',
          status: 'pending',
          content: [],
          locations: []
        },
        options: p.options ?? [
          { kind: 'allow_once', name: 'Allow', optionId: 'allow' },
          { kind: 'reject_once', name: 'Deny', optionId: 'deny' }
        ]
      });
      const outcomeStr = decision?.outcome?.outcome ?? 'unknown';
      const optionId = decision?.outcome?.optionId ?? '';
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `Permission:${outcomeStr}${optionId ? `:${optionId}` : ''}` }
          }
        }
      });
      return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
    }

    const steered = [];
    let releasedExtraText;
    let cancelled = false;
    if (spec.holdUntilTrigger || spec.holdMs) {
      const holdMs = Number(spec.holdMs ?? 10_000);
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: spec.holdThought ?? 'Holding turn' } }
        }
      });
      await new Promise(resolve => {
        let timer;
        const release = extra => {
          if (timer) clearTimeout(timer);
          if (extra) releasedExtraText = extra;
          resolve();
        };
        const cancel = () => {
          cancelled = true;
          release();
        };
        heldTurns.set(sessionId, { steered, release, cancel });
        timer = setTimeout(release, holdMs);
      });
      heldTurns.delete(sessionId);
      if (cancelled) {
        return send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } });
      }
    }

    const template = spec.replyText ?? 'Scripted reply: {{prompt}}';
    const text = renderTemplate(template, {
      prompt: promptText,
      sessionId,
      model: currentModelId,
      mode: currentModeId,
      steered,
      turnIndex: thisTurnIndex
    }) + (releasedExtraText ? ` ${releasedExtraText}` : '');

    if (text) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }
        }
      });
    }
    return send({ jsonrpc: '2.0', id, result: { stopReason: spec.stopReason ?? 'end_turn' } });
  }

  if (id !== undefined) {
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unsupported method ${method}` } });
  }
});
