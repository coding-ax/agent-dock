import { spawnSync } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SshDetachedAcpDriver,
  SshSessionDetachedError,
  listExternalSessions,
  loadExternalSessionTranscript,
  terminateRemoteSshSession,
  type SshDetachedTransportOptions
} from '@agent-dock/agent-dock-acp-client';
import {
  REPO_ROOT,
  SCRIPTED_ACP_AGENT,
  isPidAlive,
  waitForCondition
} from './_acpx-harness.js';

const cleanupDirs: string[] = [];
const cleanupCallbacks: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanupCallbacks.splice(0).reverse()) {
    await fn().catch(() => undefined);
  }
  await Promise.all(cleanupDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe('L2-A: built-in adapter launchers, external sessions & real ssh-session-host.mjs detached keepalive', () => {
  it('validates claude-acp.mjs & codex-acp.mjs launchers via fake CLI shims', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ad-l2a-launchers-'));
    cleanupDirs.push(dir);

    // 1. claude-acp.mjs delegates cleanly with AGENTDOCK_CLAUDE_ACP_COMMAND + AGENTDOCK_CLAUDE_ACP_ARGS_JSON
    const claudeLauncher = resolve(REPO_ROOT, 'packages/acp-client/agents/claude-acp.mjs');
    const claudeCapture = join(dir, 'claude-env.json');
    const claudeStub = join(dir, 'claude-stub.mjs');
    await writeFile(claudeStub, `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(claudeCapture)}, JSON.stringify({
  claudeExec: process.env.CLAUDE_CODE_EXECUTABLE ?? null,
  fromSettings: process.env.CUSTOM_CLAUDE_SETTING ?? null
}), 'utf8');
`, 'utf8');
    const fakeClaudeDir = join(dir, 'claude-config');
    const fakeBinDir = join(dir, 'bin');
    await writeFile(join(dir, 'placeholder'), '');
    await rm(join(dir, 'placeholder'));
    const { mkdirSync } = await import('node:fs');
    mkdirSync(fakeClaudeDir, { recursive: true });
    mkdirSync(fakeBinDir, { recursive: true });
    await writeFile(join(fakeClaudeDir, 'settings.json'), JSON.stringify({ env: { CUSTOM_CLAUDE_SETTING: 'sg-ok' } }), 'utf8');
    const fakeClaudeCli = join(fakeBinDir, 'claude');
    await writeFile(fakeClaudeCli, '#!/bin/sh\necho "claude 2.0.0"\n', 'utf8');
    await chmod(fakeClaudeCli, 0o755);

    const claudeRes = spawnSync(process.execPath, [claudeLauncher], {
      cwd: dir,
      env: {
        ...process.env,
        PATH: `${fakeBinDir}:${process.env.PATH ?? ''}`,
        CLAUDE_CONFIG_DIR: fakeClaudeDir,
        CLAUDE_CODE_EXECUTABLE: '',
        AGENTDOCK_CLAUDE_ACP_COMMAND: process.execPath,
        AGENTDOCK_CLAUDE_ACP_ARGS_JSON: JSON.stringify([claudeStub])
      },
      encoding: 'utf8',
      timeout: 5_000
    });
    expect(claudeRes.status, `claude-acp.mjs failed: ${claudeRes.stderr}`).toBe(0);
    const captured = JSON.parse(await readFile(claudeCapture, 'utf8'));
    expect(captured.fromSettings).toBe('sg-ok');
    expect(captured.claudeExec).toBe(fakeClaudeCli);

    // 2. codex-acp.mjs resolves CODEX_PATH shim and handles --version cleanly
    const codexLauncher = resolve(REPO_ROOT, 'packages/acp-client/agents/codex-acp.mjs');
    const fakeCodexCli = join(fakeBinDir, 'codex');
    await writeFile(fakeCodexCli, '#!/bin/sh\necho "codex-cli 0.99.0"\n', 'utf8');
    await chmod(fakeCodexCli, 0o755);
    // Warm up macOS first-exec scan on newly created script so codex-acp.mjs's 1000ms probe never flakes under load
    spawnSync(fakeCodexCli, ['--version'], { encoding: 'utf8', timeout: 5_000 });

    const codexRes = spawnSync(process.execPath, [codexLauncher, '--version'], {
      cwd: dir,
      env: {
        ...process.env,
        CODEX_PATH: fakeCodexCli
      },
      encoding: 'utf8',
      timeout: 10_000
    });
    expect(codexRes.status, `codex-acp.mjs --version failed: ${codexRes.stderr}`).toBe(0);
    expect(codexRes.stdout).toContain('codex-cli 0.99.0');
  });

  it('lists external sessions and loads historical transcripts via real stdio ACP (external-sessions.ts)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ad-l2a-ext-sessions-'));
    cleanupDirs.push(dir);
    const scenarioPath = join(dir, 'ext-scenario.json');
    await writeFile(scenarioPath, JSON.stringify({
      capabilities: { loadSession: true, listSessions: true },
      listedSessions: [
        { sessionId: 'ext-ses-alpha', cwd: dir, title: 'Alpha Investigation' },
        { sessionId: 'ext-ses-beta', cwd: dir, title: 'Beta Refactor' }
      ],
      loadReplayEvents: {
        'ext-ses-alpha': [
          { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Inspect alpha logs' } },
          { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Alpha logs look healthy.' } }
        ]
      }
    }), 'utf8');

    const extAgent = {
      id: 'scripted-ext',
      name: 'Scripted External',
      command: process.execPath,
      args: [SCRIPTED_ACP_AGENT],
      protocol: 'acp' as const,
      cwd: dir,
      env: { SCRIPTED_ACP_SCENARIO: scenarioPath },
      permissionMode: 'full-trust' as const,
      timeout: 15,
      capabilities: { pause: false, resume: true },
      builtin: false
    };

    const listRes = await listExternalSessions(extAgent, { cwd: dir, timeoutMs: 8_000 });
    expect(listRes.sessions.map(s => s.sessionId)).toEqual(['ext-ses-alpha', 'ext-ses-beta']);

    const transcript = await loadExternalSessionTranscript(extAgent, 'ext-ses-alpha', dir, { timeoutMs: 8_000 });
    expect(transcript.turns).toHaveLength(1);
    expect(transcript.turns[0]?.prompt).toBe('Inspect alpha logs');
    expect(transcript.turns[0]?.finalText).toBe('Alpha logs look healthy.');
  });

  it('runs real ssh-session-host.mjs over local Unix socket: detach mid-turn, incremental replay on reconnect, and clean host termination', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ad-l2a-ssh-host-'));
    cleanupDirs.push(root);
    const remoteBaseDir = join(root, 'remote-home');
    const remoteCwd = join(root, 'remote-repo');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(remoteCwd, { recursive: true });

    const scenarioPath = join(root, 'ssh-scenario.json');
    await writeFile(scenarioPath, JSON.stringify({
      sessionIdPrefix: 'ssh-acp',
      turns: [
        {
          match: 'detach-me',
          updates: [
            { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'part-before-detach ' } } },
            { delayMs: 350, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'part-after-detach' } } }
          ],
          replyText: ''
        }
      ]
    }), 'utf8');

    const transport: SshDetachedTransportOptions = {
      sshCommand: '/bin/sh',
      buildSshArgs: (_host, remoteShellScript) => ['-c', remoteShellScript],
      remoteBaseDir,
      remoteAdapterCommand: {
        command: process.execPath,
        args: ['-e', `process.env.SCRIPTED_ACP_SCENARIO=${JSON.stringify(scenarioPath)}; import(${JSON.stringify(pathToFileURL(SCRIPTED_ACP_AGENT).href)});`]
      },
      reconnectDelaysMs: [50, 100, 150],
      unreachableAfterAttempts: 2
    };

    const sessionId = 'l2a-ssh-detached-1';
    cleanupCallbacks.push(async () => {
      await terminateRemoteSshSession({ sshHost: 'local-sim', sessionId, localCwd: root, transport });
    });

    const agent = {
      id: 'codex',
      name: 'Codex SSH',
      command: process.execPath,
      args: [SCRIPTED_ACP_AGENT],
      protocol: 'acp' as const,
      cwd: remoteCwd,
      env: { SCRIPTED_ACP_SCENARIO: scenarioPath },
      permissionMode: 'full-trust' as const,
      timeout: 20,
      capabilities: { pause: false, resume: true },
      builtin: false
    };

    const events1: any[] = [];
    const driver1 = new SshDetachedAcpDriver(agent, {
      sessionId,
      sshHost: 'local-sim',
      remoteCwd,
      localCwd: root,
      transport,
      onEvent: ev => events1.push(ev),
      onExit: () => undefined
    });

    await driver1.start();
    const meta1 = driver1.getEngineMeta();
    const statePath = join(remoteBaseDir, 'ssh-sessions', sessionId, 'state.json');
    const hostState = JSON.parse(await readFile(statePath, 'utf8')) as { pid?: number };
    const hostPid = hostState.pid;
    expect(hostPid).toBeGreaterThan(0);
    expect(isPidAlive(hostPid!)).toBe(true);

    // Start turn, wait for first chunk, then detach locally (simulating daemon restart)
    const send1 = driver1.send('detach-me', { turnId: 'task_l2a_detach_1' }).catch(err => err);
    await waitForCondition(() => events1.some(e => e.type === 'text' && String(e.data?.text ?? '').includes('part-before-detach')));
    const seqBeforeDetach = driver1.getEngineMeta().remoteSeq ?? 0;
    await driver1.detach();
    expect(await send1).toBeInstanceOf(SshSessionDetachedError);

    // Remote host stays alive while detached and finishes the turn!
    expect(isPidAlive(hostPid!)).toBe(true);
    await waitForCondition(async () => {
      const st = JSON.parse(await readFile(statePath, 'utf8')) as { turns?: Record<string, { status?: string }> };
      return st.turns?.task_l2a_detach_1?.status === 'completed';
    }, 5_000);

    // Reconnect a brand new driver starting from seqBeforeDetach and receive incremental replay!
    const events2: any[] = [];
    const driver2 = new SshDetachedAcpDriver(agent, {
      sessionId,
      sshHost: 'local-sim',
      remoteCwd,
      localCwd: root,
      initialMeta: { ...driver1.getEngineMeta(), remoteSeq: seqBeforeDetach, sshDetached: true },
      transport,
      onEvent: ev => events2.push(ev),
      onExit: () => undefined
    });

    await driver2.attachTurn('task_l2a_detach_1', { afterSeq: seqBeforeDetach });
    expect(events2.some(e => e.type === 'text' && String(e.data?.text ?? '').includes('part-after-detach'))).toBe(true);
    expect(events2.some(e => e.type === 'completed')).toBe(true);

    // Explicitly terminate remote host and assert zero orphan host PID
    await driver2.stop({ discardSession: true });
    await terminateRemoteSshSession({ sshHost: 'local-sim', sessionId, localCwd: root, transport });
    await waitForCondition(() => !isPidAlive(hostPid!), 5_000);
  });
});
