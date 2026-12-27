import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { AcpxAdapter } from '@agent-dock/agent-dock-acp-client';
import {
  REPO_ROOT,
  SCRIPTED_ACP_AGENT,
  createRealAcpxHarness,
  readWireTrace,
  waitForAllPidsExited
} from './_acpx-harness.js';

const acpClientRequire = createRequire(resolve(REPO_ROOT, 'packages/acp-client/package.json'));
const extraDirs: string[] = [];

afterEach(async () => {
  await Promise.all(extraDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe('L2-A: real stdio ACPX lifecycle, session/load persistence & #198 same-turn context rebuild', () => {
  it('runs initialize -> session/new -> multi-turn -> stop -> session/load recovery over real stdio + SQLite', async () => {
    const h = await createRealAcpxHarness({
      prefix: 'ad-l2a-lifecycle-',
      scenario: {
        sessionIdPrefix: 'persist-ses',
        defaultTurn: { replyText: 'OK[{{sessionId}}]:{{prompt}}' }
      }
    });

    try {
      const session = await h.runtime.start({ agentId: h.agent.id, cwd: h.dir });
      const t1 = await h.runtime.send(session.id, 'turn-one');
      expect(t1.status).toBe('completed');
      expect(t1.finalText).toContain('OK[persist-ses-1]:turn-one');

      // Stop (hibernate), resume, and run Turn 2: must invoke real session/load with the same sessionId
      await h.runtime.stop(session.id);
      await h.runtime.resume(session.id);
      const t2 = await h.runtime.send(session.id, 'turn-two');
      expect(t2.status).toBe('completed');
      expect(t2.finalText).toContain('OK[persist-ses-1]:turn-two');

      const trace = readWireTrace(h.wireTracePath);
      const methods = trace.filter(entry => entry.dir === 'in' && entry.msg.method).map(entry => entry.msg.method);
      expect(methods).toContain('initialize');
      expect(methods).toContain('session/new');
      expect(methods).toContain('session/load');
    } finally {
      await h.cleanup();
    }
  });

  it('propagates stale session error from AcpxExecutionEngine -> AgentDockRuntime and injects <previous-conversation-summary> on SAME turn (#198/#201)', async () => {
    const h = await createRealAcpxHarness({
      prefix: 'ad-l2a-rebuild-',
      scenario: {
        rejectUnknownLoad: true,
        sessionIdPrefix: 'rebuilt-ses',
        defaultTurn: { replyText: 'Reply({{sessionId}}):{{prompt}}' }
      }
    });

    try {
      const session = await h.runtime.start({ agentId: h.agent.id, cwd: h.dir });
      const t1 = await h.runtime.send(session.id, 'Project secret token is LION-CITY-88');
      expect(t1.status).toBe('completed');

      // Hibernate session and wipe backend's known session list to simulate server-side expiry
      await h.runtime.stop(session.id);
      await writeFile(h.sessionStateFile, JSON.stringify({ sessions: [] }), 'utf8');
      await h.runtime.resume(session.id);

      // Turn 2: AcpxExecutionEngine has recoverMissingSessionOnSend=false, so AgentDockRuntime
      // catches stale session/load error, rebuilds a fresh ACP session, and injects SQLite summary on Turn 2 itself!
      const t2 = await h.runtime.send(session.id, 'What was the secret token?');
      expect(t2.status).toBe('completed');

      const trace = readWireTrace(h.wireTracePath);
      const promptCalls = trace.filter(entry => entry.dir === 'in' && entry.msg.method === 'session/prompt');
      expect(promptCalls.length).toBeGreaterThanOrEqual(2);
      const turn2WirePrompt = (promptCalls[1]?.msg.params?.prompt ?? []).map((p: any) => p.text ?? '').join('');
      expect(turn2WirePrompt).toContain('<previous-conversation-summary');
      expect(turn2WirePrompt).toContain('LION-CITY-88');
      expect(turn2WirePrompt).toContain('What was the secret token?');

      const events = await h.runtime.getEvents(session.id);
      expect(events.some(e => e.type === 'status' && (e.data as any)?.state === 'session_rebuilt')).toBe(true);

      // Turn 3 must NOT re-inject the context bridge
      const t3 = await h.runtime.send(session.id, 'Third turn clean check');
      expect(t3.status).toBe('completed');
      const traceAfter3 = readWireTrace(h.wireTracePath);
      const lastWirePrompt = (traceAfter3.filter(e => e.dir === 'in' && e.msg.method === 'session/prompt').at(-1)?.msg.params?.prompt ?? [])
        .map((p: any) => p.text ?? '')
        .join('');
      expect(lastWirePrompt).toBe('Third turn clean check');
      expect(lastWirePrompt).not.toContain('<previous-conversation-summary');
    } finally {
      await h.cleanup();
    }
  });

  it('persists reset_on_next_ensure on stop({ discardSession: true }) even when runtime.close() throws (#198)', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'ad-l2a-discard-'));
    extraDirs.push(cwd);
    const pidFile = join(cwd, 'pids.txt');
    const scenarioPath = join(cwd, 'scenario.json');
    await writeFile(scenarioPath, JSON.stringify({ pidFilePath: pidFile }), 'utf8');

    const acpxRuntime = await import(pathToFileURL(acpClientRequire.resolve('acpx/runtime')).href);
    const store = acpxRuntime.createRuntimeStore({ stateDir: join(cwd, '.agentdock', 'acpx') });
    const sessionKey = 'l2a-discard-reset';

    const adapter = new AcpxAdapter(
      {
        id: 'scripted',
        name: 'Scripted',
        command: process.execPath,
        args: [SCRIPTED_ACP_AGENT],
        protocol: 'acp',
        cwd,
        env: { SCRIPTED_ACP_SCENARIO: scenarioPath },
        permissionMode: 'full-trust',
        timeout: 10,
        capabilities: { pause: false, resume: true },
        builtin: false
      },
      { sessionKey, onEvent: () => undefined }
    );

    await adapter.start();
    const internal = adapter as any;
    const origHandle = internal.handle;
    const origClose = internal.runtime.close.bind(internal.runtime);
    internal.runtime.close = async () => { throw new Error('injected close crash'); };

    try {
      await expect(adapter.stop({ discardSession: true })).rejects.toThrow('injected close crash');
      const persisted = await store.load(sessionKey);
      expect(persisted?.acpx?.reset_on_next_ensure).toBe(true);
    } finally {
      internal.runtime.close = origClose;
      await origClose({ handle: origHandle, reason: 'l2a-cleanup' }).catch(() => undefined);
      await waitForAllPidsExited(pidFile, 3_000);
    }
  });
});
