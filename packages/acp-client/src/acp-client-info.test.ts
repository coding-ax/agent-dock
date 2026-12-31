import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentConfig } from '@agent-dock/agent-dock-shared';
import { listExternalSessions, loadExternalSessionTranscript, resolveDirectAcpClientInfo } from './external-sessions.js';
import { SshDetachedAcpDriver, type SshDetachedTransportOptions } from './ssh-detached-driver.js';

const require = createRequire(import.meta.url);
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function writeRecordingAcpScript(
  dir: string,
  fileName: string,
  logPath: string,
  options: { failSessionNew?: { code: number; message: string; data?: unknown }; failPrompt?: { code: number; message: string; data?: unknown } } = {}
): Promise<string> {
  const scriptPath = join(dir, fileName);
  const code = `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import readline from 'node:readline';

const logPath = ${JSON.stringify(logPath)};
const failSessionNew = ${JSON.stringify(options.failSessionNew ?? null)};
const failPrompt = ${JSON.stringify(options.failPrompt ?? null)};
const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n');
const defaultClientInfo = { name: '@agentclientprotocol/codex-acp', version: '2.18.0', title: 'Codex ACP' };

readline.createInterface({ input: process.stdin }).on('line', line => {
  if (!line.trim()) return;
  const { id, method, params = {} } = JSON.parse(line);
  if (method === 'initialize') {
    const effectiveClientInfo = {
      name: params.clientInfo?.name ?? defaultClientInfo.name,
      version: params.clientInfo?.version ?? defaultClientInfo.version,
      title: params.clientInfo?.title ?? defaultClientInfo.title
    };
    appendFileSync(logPath, JSON.stringify({
      method,
      hasClientInfoKey: Object.hasOwn(params, 'clientInfo'),
      params,
      effectiveClientInfo
    }) + '\\n');
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params.protocolVersion ?? 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, close: true } },
        authMethods: []
      }
    });
  }
  appendFileSync(logPath, JSON.stringify({ method, params }) + '\\n');
  if (method === 'session/new') {
    if (failSessionNew) return send({ jsonrpc: '2.0', id, error: failSessionNew });
    return send({ jsonrpc: '2.0', id, result: { sessionId: 'ses-probe-1' } });
  }
  if (method === 'session/list') {
    return send({ jsonrpc: '2.0', id, result: { sessions: [{ sessionId: 'ext-1', cwd: '/tmp/ws', title: 'Probe' }] } });
  }
  if (method === 'session/load') {
    return send({ jsonrpc: '2.0', id, result: {} });
  }
  if (method === 'session/prompt') {
    if (failPrompt) return send({ jsonrpc: '2.0', id, error: failPrompt });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } }
    });
    return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  }
  if (method === 'session/close' || method === 'session/set_mode') {
    return send({ jsonrpc: '2.0', id, result: {} });
  }
});
`;
  await writeFile(scriptPath, code, 'utf8');
  await chmod(scriptPath, 0o755);
  return scriptPath;
}

async function readJsonLines(filePath: string): Promise<Array<Record<string, any>>> {
  const raw = await readFile(filePath, 'utf8');
  return raw.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}

function makeAgent(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    id: 'codex',
    name: 'Codex',
    command: process.execPath,
    args: [],
    protocol: 'acp',
    env: {},
    permissionMode: 'full-trust',
    timeout: 10,
    capabilities: { pause: false, resume: true },
    builtin: true,
    ...overrides
  };
}

describe('ACP clientInfo default-passthrough & compatibility allowlist (#230)', () => {
  it('omits clientInfo in acpx initialize for codex-acp, claude-acp, and antigravity so adapters keep defaultClientInfo', async () => {
    const acpxRuntime = await import(pathToFileURL(require.resolve('acpx/runtime')).href);
    const cwd = await mkdtemp(join(tmpdir(), 'ad-issue230-acpx-'));
    tempDirs.push(cwd);

    for (const adapter of [
      { key: 'codex', file: 'codex-acp.mjs' },
      { key: 'claude', file: 'claude-acp.mjs' },
      { key: 'antigravity', file: 'antigravity-acp.mjs' }
    ]) {
      const logPath = join(cwd, `${adapter.key}.jsonl`);
      const script = await writeRecordingAcpScript(cwd, adapter.file, logPath);
      const rt = acpxRuntime.createAcpRuntime({
        cwd,
        timeoutMs: 10_000,
        sessionStore: acpxRuntime.createRuntimeStore({ stateDir: join(cwd, `${adapter.key}-state`) }),
        agentRegistry: acpxRuntime.createAgentRegistry({ overrides: { [adapter.key]: [process.execPath, script] } }),
        permissionMode: 'approve-all',
        nonInteractivePermissions: 'fail'
      });
      try {
        const handle = await rt.ensureSession({ sessionKey: `probe-${adapter.key}`, agent: adapter.key, mode: 'persistent', cwd });
        await rt.close({ handle, reason: 'done' });
      } finally {
        await rt.shutdown();
      }

      const ops = await readJsonLines(logPath);
      const init = ops.find(op => op.method === 'initialize');
      expect(init, `${adapter.key}: expected initialize call`).toBeDefined();
      expect(init?.hasClientInfoKey, `${adapter.key}: initialize must omit clientInfo`).toBe(false);
      expect(init?.params?.clientInfo).toBeUndefined();
      // Simulates @agentclientprotocol/codex-acp defaultClientInfo fallback
      expect(init?.effectiveClientInfo?.name).toBe('@agentclientprotocol/codex-acp');

      if (adapter.key === 'claude') {
        const sessionNew = ops.find(op => op.method === 'session/new');
        expect(sessionNew?.params?._meta?.claudeCode?.options?.settingSources).toEqual(
          expect.arrayContaining(['project', 'local'])
        );
      }
    }
  });

  it('preserves windsurf clientInfo and diagnostics _meta for devin compatibility allowlist in acpx', async () => {
    const acpxRuntime = await import(pathToFileURL(require.resolve('acpx/runtime')).href);
    const cwd = await mkdtemp(join(tmpdir(), 'ad-issue230-devin-'));
    tempDirs.push(cwd);

    const logPath = join(cwd, 'devin.jsonl');
    const devinBin = await writeRecordingAcpScript(cwd, 'devin', logPath);

    const prevVersion = process.env.ACPX_DEVIN_WINDSURF_VERSION;
    process.env.ACPX_DEVIN_WINDSURF_VERSION = '1.222.0';
    const rt = acpxRuntime.createAcpRuntime({
      cwd,
      timeoutMs: 10_000,
      sessionStore: acpxRuntime.createRuntimeStore({ stateDir: join(cwd, 'devin-state') }),
      agentRegistry: acpxRuntime.createAgentRegistry({ overrides: { devin: [devinBin, 'acp'] } }),
      permissionMode: 'approve-all',
      nonInteractivePermissions: 'fail'
    });
    try {
      const handle = await rt.ensureSession({ sessionKey: 'probe-devin', agent: 'devin', mode: 'persistent', cwd });
      await rt.close({ handle, reason: 'done' });
    } finally {
      await rt.shutdown();
      if (prevVersion === undefined) delete process.env.ACPX_DEVIN_WINDSURF_VERSION;
      else process.env.ACPX_DEVIN_WINDSURF_VERSION = prevVersion;
    }

    const ops = await readJsonLines(logPath);
    const init = ops.find(op => op.method === 'initialize');
    expect(init?.hasClientInfoKey).toBe(true);
    expect(init?.params?.clientInfo).toEqual({ name: 'windsurf', version: '1.222.0' });
    expect(init?.params?.clientCapabilities?._meta).toEqual({ 'cognition.ai/requestDiagnostics': true });
  });

  it('omits clientInfo in direct external-sessions list/load handshakes for codex and preserves devin allowlist', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'ad-issue230-ext-'));
    tempDirs.push(cwd);

    expect(resolveDirectAcpClientInfo('codex-acp', [])).toBeUndefined();
    expect(resolveDirectAcpClientInfo('/usr/local/bin/claude-agent-acp', [])).toBeUndefined();
    expect(resolveDirectAcpClientInfo('/usr/local/bin/devin', ['acp'])).toEqual({
      name: 'windsurf',
      version: process.env.ACPX_DEVIN_WINDSURF_VERSION ?? '1.110.1'
    });
    expect(resolveDirectAcpClientInfo('/usr/local/bin/devin', ['--version'])).toBeUndefined();

    const listLog = join(cwd, 'ext-list.jsonl');
    const codexBin = await writeRecordingAcpScript(cwd, 'codex-acp', listLog);
    const listed = await listExternalSessions(makeAgent({ id: 'codex', command: codexBin, args: [], cwd }), { timeoutMs: 5_000 });
    expect(listed.supported).toBe(true);

    const listInit = (await readJsonLines(listLog)).find(op => op.method === 'initialize');
    expect(listInit?.hasClientInfoKey).toBe(false);
    expect(listInit?.params?.clientInfo).toBeUndefined();
    expect(listInit?.effectiveClientInfo?.name).toBe('@agentclientprotocol/codex-acp');

    const loadLog = join(cwd, 'ext-load.jsonl');
    const codexLoadBin = await writeRecordingAcpScript(cwd, 'codex-acp-load', loadLog);
    const loaded = await loadExternalSessionTranscript(
      makeAgent({ id: 'codex', command: codexLoadBin, args: [], cwd }),
      'ext-1',
      '/tmp/ws',
      { timeoutMs: 5_000 }
    );
    expect(loaded.replayed).toBe(true);
    const loadInit = (await readJsonLines(loadLog)).find(op => op.method === 'initialize');
    expect(loadInit?.hasClientInfoKey).toBe(false);
    expect(loadInit?.params?.clientInfo).toBeUndefined();

    const devinLog = join(cwd, 'ext-devin.jsonl');
    const devinBin = await writeRecordingAcpScript(cwd, 'devin', devinLog);
    await listExternalSessions(makeAgent({ id: 'devin', name: 'Devin', command: devinBin, args: ['acp'], cwd }), { timeoutMs: 5_000 });
    const devinInit = (await readJsonLines(devinLog)).find(op => op.method === 'initialize');
    expect(devinInit?.hasClientInfoKey).toBe(true);
    expect(devinInit?.params?.clientInfo).toMatchObject({ name: 'windsurf' });
  });

  it('omits clientInfo in ssh-session-host.mjs initialize and propagates JSON-RPC error.data.details on failure', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'ad-issue230-ssh-'));
    tempDirs.push(cwd);
    const remoteBaseDir = join(cwd, 'remote-agentdock');

    const okLog = join(cwd, 'ssh-ok.jsonl');
    const okScript = await writeRecordingAcpScript(cwd, 'codex-acp-remote.mjs', okLog, {
      failPrompt: {
        code: -32603,
        message: 'Internal error',
        data: { details: 'Codex did not return any models' }
      }
    });

    const localTransport = (scriptPath: string): SshDetachedTransportOptions => ({
      sshCommand: '/bin/sh',
      buildSshArgs: (_host, remoteShellScript) => ['-c', remoteShellScript],
      remoteBaseDir,
      remoteAdapterCommand: { command: process.execPath, args: [scriptPath] },
      remoteIdleTimeoutMs: 5_000
    });

    const driver = new SshDetachedAcpDriver(makeAgent({ id: 'codex', cwd }), {
      sessionId: 'ses-issue230-ssh-ok',
      sshHost: 'local-test-host',
      remoteCwd: cwd,
      localCwd: cwd,
      transport: localTransport(okScript),
      onEvent: () => undefined
    });

    try {
      await driver.start();
      const ops = await readJsonLines(okLog);
      const init = ops.find(op => op.method === 'initialize');
      expect(init?.hasClientInfoKey).toBe(false);
      expect(init?.params?.clientInfo).toBeUndefined();
      expect(init?.effectiveClientInfo?.name).toBe('@agentclientprotocol/codex-acp');

      await expect(driver.send('hello')).rejects.toMatchObject({
        message: 'Codex did not return any models',
        data: { details: 'Codex did not return any models' }
      });
    } finally {
      await driver.stop({ discardSession: true }).catch(() => undefined);
    }

    const failInitLog = join(cwd, 'ssh-fail-init.jsonl');
    const failInitScript = await writeRecordingAcpScript(cwd, 'codex-acp-fail-init.mjs', failInitLog, {
      failSessionNew: {
        code: -32603,
        message: 'Internal error',
        data: { details: 'Codex did not return any models' }
      }
    });

    const failingDriver = new SshDetachedAcpDriver(makeAgent({ id: 'codex', cwd }), {
      sessionId: 'ses-issue230-ssh-fail-init',
      sshHost: 'local-test-host',
      remoteCwd: cwd,
      localCwd: cwd,
      transport: localTransport(failInitScript),
      onEvent: () => undefined
    });

    try {
      await expect(failingDriver.start()).rejects.toMatchObject({
        message: 'Codex did not return any models',
        data: { details: 'Codex did not return any models' }
      });
    } finally {
      await failingDriver.stop({ discardSession: true }).catch(() => undefined);
    }
  });
});
