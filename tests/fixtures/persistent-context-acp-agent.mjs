import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin });
const send = message => process.stdout.write(`${JSON.stringify(message)}\n`);
const stateFile = process.env.mock_acp_state_file;
const requestLogFile = process.env.mock_request_log;
const activeHeldTurns = new Map();
const inMemorySessions = new Map();

function readState() {
  if (!stateFile) {
    return Object.fromEntries(inMemorySessions.entries());
  }
  if (!existsSync(stateFile)) return {};
  try {
    return JSON.parse(readFileSync(stateFile, 'utf8'));
  } catch {
    return {};
  }
}

function writeState(state) {
  if (!stateFile) {
    inMemorySessions.clear();
    for (const [id, history] of Object.entries(state)) inMemorySessions.set(id, history);
    return;
  }
  writeFileSync(stateFile, JSON.stringify(state), 'utf8');
}

function recordRequest(entry) {
  if (!requestLogFile) return;
  appendFileSync(requestLogFile, `${JSON.stringify(entry)}\n`, 'utf8');
}

const modes = () => ({
  currentModeId: 'agent',
  availableModes: ['agent', 'read-only', 'agent-full-access'].map(id => ({ id, name: id }))
});

rl.on('line', async line => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  const { id, method, params = {} } = message;
  if (!method) return;

  if (method === 'initialize') {
    recordRequest({ method, pid: process.pid });
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params.protocolVersion,
        agentCapabilities: { loadSession: true, promptCapabilities: { image: false, audio: false, embeddedContext: false } },
        authMethods: [],
        agentInfo: { name: 'Persistent Context Mock ACP', version: '1.0.0' }
      }
    });
  }

  if (method === 'session/new') {
    const sessionId = `persistent-${randomUUID()}`;
    const state = readState();
    state[sessionId] = [];
    writeState(state);
    recordRequest({ method, sessionId, pid: process.pid });
    return send({ jsonrpc: '2.0', id, result: { sessionId, modes: modes() } });
  }

  if (method === 'session/load' || method === 'session/resume') {
    const sessionId = params.sessionId;
    const state = readState();
    recordRequest({ method, sessionId, pid: process.pid });
    if (!sessionId || !Array.isArray(state[sessionId])) {
      return send({ jsonrpc: '2.0', id, error: { code: -32602, message: `Resource not found: ${sessionId}` } });
    }
    return send({ jsonrpc: '2.0', id, result: { modes: modes() } });
  }

  if (method === 'session/set_mode') {
    recordRequest({ method, sessionId: params.sessionId, modeId: params.modeId, pid: process.pid });
    return send({ jsonrpc: '2.0', id, result: {} });
  }

  if (method === 'session/prompt') {
    const sessionId = params.sessionId;
    const prompt = (params.prompt ?? []).map(part => part.text ?? '').join('');
    recordRequest({ method, sessionId, prompt, pid: process.pid });

    const state = readState();
    if (!Array.isArray(state[sessionId])) state[sessionId] = [];
    state[sessionId].push(prompt);
    writeState(state);

    if (prompt.includes('hold')) {
      const holdMs = Number(process.env.mock_acp_hold_prompt_ms || 10_000);
      let cancelled = false;
      let finish = () => {};
      let timer;
      const done = new Promise(resolve => {
        finish = () => {
          if (timer) clearTimeout(timer);
          resolve();
        };
        timer = setTimeout(resolve, Number.isFinite(holdMs) && holdMs > 0 ? holdMs : 10_000);
      });
      const held = {
        cancel: () => {
          cancelled = true;
          finish();
        }
      };
      activeHeldTurns.set(sessionId, held);
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: `Holding turn: ${prompt}` } }
        }
      });
      await done;
      if (activeHeldTurns.get(sessionId) === held) activeHeldTurns.delete(sessionId);
      if (cancelled) {
        return send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } });
      }
    }

    const latestHistory = readState()[sessionId] ?? [prompt];
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: JSON.stringify(latestHistory) }
        }
      }
    });
    return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  }

  if (method === 'session/cancel') {
    recordRequest({ method, sessionId: params.sessionId, pid: process.pid });
    const held = activeHeldTurns.get(params.sessionId);
    if (held) held.cancel();
    return;
  }

  if (id !== undefined) {
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unsupported method ${method}` } });
  }
});
