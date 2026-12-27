import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { AcpxAdapter } from '@agent-dock/agent-dock-acp-client';
import { REPO_ROOT, SCRIPTED_ACP_AGENT, readWireTrace, waitForAllPidsExited } from './_acpx-harness.js';

const acpClientRequire = createRequire(resolve(REPO_ROOT, 'packages/acp-client/package.json'));
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe('L2-A: control-plane timeouts, zero zombie child PIDs & acpx patches under real stdio', () => {
  it('bounds hanging session/new and kills the stalled child process with zero zombie PIDs', async () => {
    const acpxRuntime = await import(pathToFileURL(acpClientRequire.resolve('acpx/runtime')).href);
    const cwd = await mkdtemp(join(tmpdir(), 'ad-l2a-hang-new-'));
    dirs.push(cwd);
    const pidFile = join(cwd, 'pids.txt');
    const scenarioPath = join(cwd, 'scenario.json');
    await writeFile(scenarioPath, JSON.stringify({
      pidFilePath: pidFile,
      hangMethods: ['session/new']
    }), 'utf8');

    const runtime = acpxRuntime.createAcpRuntime({
      cwd,
      timeoutMs: 700,
      sessionStore: acpxRuntime.createRuntimeStore({ stateDir: join(cwd, 'state') }),
      agentRegistry: acpxRuntime.createAgentRegistry({
        overrides: { mock: [process.execPath, SCRIPTED_ACP_AGENT] }
      }),
      permissionMode: 'approve-all',
      nonInteractivePermissions: 'fail'
    });

    const prevEnv = process.env.SCRIPTED_ACP_SCENARIO;
    process.env.SCRIPTED_ACP_SCENARIO = scenarioPath;
    try {
      const start = Date.now();
      await expect(
        runtime.ensureSession({ sessionKey: 'hang-new', agent: 'mock', mode: 'persistent', cwd })
      ).rejects.toThrow(/Timed out|did not complete within 700ms|timeout/i);
      expect(Date.now() - start).toBeLessThan(3_500);
    } finally {
      if (prevEnv === undefined) delete process.env.SCRIPTED_ACP_SCENARIO;
      else process.env.SCRIPTED_ACP_SCENARIO = prevEnv;
      await runtime.shutdown();
    }

    const pids = await waitForAllPidsExited(pidFile, 3_000);
    expect(pids.length).toBeGreaterThanOrEqual(1);
  });

  it('bounds hanging set_mode, set_model, set_config_option & _session/steering across retained, temporary & active-turn branches with zero zombies', async () => {
    const acpxRuntime = await import(pathToFileURL(acpClientRequire.resolve('acpx/runtime')).href);
    const cwd = await mkdtemp(join(tmpdir(), 'ad-l2a-hang-ctrl-'));
    dirs.push(cwd);
    const pidFile = join(cwd, 'pids.txt');
    const scenarioPath = join(cwd, 'scenario.json');
    await writeFile(scenarioPath, JSON.stringify({
      pidFilePath: pidFile,
      capabilities: { loadSession: true, steering: 'injected' },
      configOptions: [
        { id: 'model', category: 'model', type: 'select', currentValue: 'm1', options: [{ value: 'm1', name: 'm1' }, { value: 'm2', name: 'm2' }] }
      ],
      hangMethods: ['session/set_mode', 'session/set_model', 'session/set_config_option', '_session/steering'],
      defaultTurn: { holdMs: 5_000 }
    }), 'utf8');

    const prevEnv = process.env.SCRIPTED_ACP_SCENARIO;
    process.env.SCRIPTED_ACP_SCENARIO = scenarioPath;
    const runtime = acpxRuntime.createAcpRuntime({
      cwd,
      timeoutMs: 650,
      sessionStore: acpxRuntime.createRuntimeStore({ stateDir: join(cwd, 'state') }),
      agentRegistry: acpxRuntime.createAgentRegistry({
        overrides: { mock: [process.execPath, SCRIPTED_ACP_AGENT] }
      }),
      permissionMode: 'approve-all',
      nonInteractivePermissions: 'fail'
    });

    try {
      const handle = await runtime.ensureSession({ sessionKey: 'hang-ctrl-branches', agent: 'mock', mode: 'persistent', cwd });

      // 1. Retained owner branch
      await expect(runtime.setMode({ handle, mode: 'default' })).rejects.toThrow(/Timed out after 650ms/);

      // 2. Temporary control session branch after releasing retained owner
      await runtime.close({ handle, reason: 'release-retained' });
      await expect(runtime.setConfigOption({ handle, key: 'model', value: 'm2' })).rejects.toThrow(/Timed out after 650ms/);

      // 3. Active turn controller branch
      const turn = runtime.startTurn({
        handle,
        text: 'hold active turn',
        mode: 'prompt',
        requestId: 'req-l2a-ctrl',
        timeoutMs: 0
      });
      await turn.promptStarted;
      const iter = turn.events[Symbol.asyncIterator]();
      await iter.next();

      await expect(runtime.setMode({ handle, mode: 'default' })).rejects.toThrow(/Timed out after 650ms/);
      await expect(runtime.setModel({ handle, model: 'm2' })).rejects.toThrow(/Timed out after 650ms/);
      await expect(runtime.setConfigOption({ handle, key: 'model', value: 'm2' })).rejects.toThrow(/Timed out after 650ms/);
      await expect(runtime.steerTurn({ handle, text: 'nudge', requestId: 'req-l2a-steer' })).rejects.toThrow(/Timed out after 650ms/);

      await turn.cancel({ reason: 'l2a-done' });
      await turn.result;
    } finally {
      if (prevEnv === undefined) delete process.env.SCRIPTED_ACP_SCENARIO;
      else process.env.SCRIPTED_ACP_SCENARIO = prevEnv;
      await runtime.shutdown();
    }

    const pids = await waitForAllPidsExited(pidFile, 3_500);
    expect(pids.length).toBeGreaterThanOrEqual(1);
  });

  it('verifies codex-acp.mjs 4000ms close-grace patch, claude-acp.mjs recognition & cursor-agent --trust injection', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'ad-l2a-patches-'));
    dirs.push(cwd);

    // 1. codex-acp.mjs stdin-end close grace (450ms flush > 100ms default)
    const codexScript = join(cwd, 'codex-acp.mjs');
    await copyFile(SCRIPTED_ACP_AGENT, codexScript);
    const codexMarker = join(cwd, 'codex-flushed.txt');
    const codexPidFile = join(cwd, 'codex-pids.txt');
    const codexScenario = join(cwd, 'codex-scenario.json');
    await writeFile(codexScenario, JSON.stringify({
      pidFilePath: codexPidFile,
      stdinCloseDelayMs: 450,
      stdinCloseMarkerFile: codexMarker
    }), 'utf8');

    const codexAdapter = new AcpxAdapter({
      id: 'codex',
      name: 'Codex',
      command: process.execPath,
      args: [codexScript],
      protocol: 'acp',
      cwd,
      env: { SCRIPTED_ACP_SCENARIO: codexScenario },
      permissionMode: 'ask',
      timeout: 15,
      capabilities: { pause: false, resume: true },
      builtin: false
    }, { sessionKey: 'l2a-codex-grace', onEvent: () => undefined });

    await codexAdapter.start();
    await codexAdapter.stop();
    await waitForAllPidsExited(codexPidFile, 3_000);
    expect(existsSync(codexMarker)).toBe(true);
    expect(await readFile(codexMarker, 'utf8')).toMatch(/^flushed:\d+$/);

    // 2. claude-acp.mjs recognition injects _meta.claudeCode.options.settingSources
    const claudeScript = join(cwd, 'claude-acp.mjs');
    await copyFile(SCRIPTED_ACP_AGENT, claudeScript);
    const claudeWire = join(cwd, 'claude-wire.jsonl');
    const claudePidFile = join(cwd, 'claude-pids.txt');
    const claudeScenario = join(cwd, 'claude-scenario.json');
    await writeFile(claudeScenario, JSON.stringify({
      pidFilePath: claudePidFile,
      wireTracePath: claudeWire
    }), 'utf8');

    const claudeAdapter = new AcpxAdapter({
      id: 'claude',
      name: 'Claude',
      command: process.execPath,
      args: [claudeScript],
      protocol: 'acp',
      cwd,
      env: { SCRIPTED_ACP_SCENARIO: claudeScenario },
      permissionMode: 'full-trust',
      timeout: 15,
      capabilities: { pause: false, resume: true },
      builtin: false
    }, { sessionKey: 'l2a-claude-detect', onEvent: () => undefined });

    try {
      await claudeAdapter.start();
      await claudeAdapter.send('ping');
    } finally {
      await claudeAdapter.stop({ discardSession: true });
    }
    await waitForAllPidsExited(claudePidFile, 3_000);
    const claudeTrace = readWireTrace(claudeWire);
    const claudeNew = claudeTrace.find(e => e.dir === 'in' && e.msg.method === 'session/new');
    expect(claudeNew?.msg.params?._meta?.claudeCode?.options?.settingSources).toEqual(
      expect.arrayContaining(['project', 'local'])
    );

    // 3. cursor-agent --trust injection under full-trust
    const cursorBin = join(cwd, 'cursor-agent');
    const cursorArgvFile = join(cwd, 'cursor-argv.json');
    await writeFile(cursorBin, `#!${process.execPath}
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(cursorArgvFile)}, JSON.stringify(process.argv.slice(2)), 'utf8');
await import(${JSON.stringify(pathToFileURL(SCRIPTED_ACP_AGENT).href)});
`, 'utf8');
    await chmod(cursorBin, 0o755);

    const cursorAdapter = new AcpxAdapter({
      id: 'cursor',
      name: 'Cursor',
      command: cursorBin,
      args: ['acp'],
      protocol: 'acp',
      cwd,
      env: {},
      permissionMode: 'full-trust',
      timeout: 15,
      capabilities: { pause: false, resume: true },
      builtin: false
    }, { sessionKey: 'l2a-cursor-trust', onEvent: () => undefined });

    try {
      await cursorAdapter.start();
    } finally {
      await cursorAdapter.stop({ discardSession: true });
    }
    const cursorArgv = JSON.parse(await readFile(cursorArgvFile, 'utf8')) as string[];
    expect(cursorArgv.indexOf('--trust')).toBeGreaterThanOrEqual(0);
    expect(cursorArgv.indexOf('--trust')).toBeLessThan(cursorArgv.indexOf('acp'));
  });
});
