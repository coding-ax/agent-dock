import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MockHerdrServer } from './mock-server.js';
import { resolveHerdrSocketPath } from './protocol.js';
import { HerdrRpcError, HerdrSocketClient } from './socket-client.js';
import { attachHerdrTerminal } from './terminal-bridge.js';
import { buildHerdrAgentArgs, probeHerdrHealth } from './catalog.js';

describe('HerdrSocketClient over real local Unix Domain Socket', () => {
  let server: MockHerdrServer | undefined;

  afterEach(async () => {
    if (server) {
      await server.close();
      server = undefined;
    }
  });

  it('resolves shared default and isolated named session socket paths', () => {
    expect(resolveHerdrSocketPath({ homeDir: '/Users/alice', env: {} }))
      .toBe('/Users/alice/.config/herdr/herdr.sock');
    expect(resolveHerdrSocketPath({ homeDir: '/Users/alice', sessionName: 'agentdock', env: {} }))
      .toBe('/Users/alice/.config/herdr/sessions/agentdock/herdr.sock');
    expect(resolveHerdrSocketPath({ socketPath: '/tmp/custom.sock', sessionName: 'ignored', env: {} }))
      .toBe('/tmp/custom.sock');
  });

  it('runs full lifecycle: ping, spawn, prompt, events.subscribe, recent_unwrapped, blocked -> send_keys, close', async () => {
    server = new MockHerdrServer({
      onPrompt: (pane, text, helpers) => {
        setTimeout(() => {
          helpers.appendOutput(pane.pane.pane_id, `Working on: ${text}`);
          helpers.setStatus(pane.pane.pane_id, 'blocked', { stateLabels: { blocked: 'Approve rm command?' } });
        }, 15);
      },
      onSendKeys: (pane, keys, helpers) => {
        if (keys.includes('enter')) {
          helpers.appendOutput(pane.pane.pane_id, 'Approved and completed.');
          helpers.setStatus(pane.pane.pane_id, 'done');
        }
      }
    });
    const socketPath = await server.listen();
    const client = new HerdrSocketClient({ socketPath });

    const pong = await client.ping();
    expect(pong).toMatchObject({ type: 'pong', version: '0.9.5', protocol: 1 });

    const created = await client.workspaceCreate({
      cwd: '/tmp/demo',
      label: 'ad-test',
      env: { agentdock_session_id: 'ses_1', agentdock_database: '/tmp/db.sqlite' }
    });
    expect(created.root_pane.pane_id).toBe('pane_1');

    const started = await client.agentStart({
      name: 'ad-ses1',
      kind: 'claude',
      pane_id: created.root_pane.pane_id,
      args: ['--dangerously-skip-permissions']
    });
    expect(started.agent.agent).toBe('claude');

    const seenStatuses: string[] = [];
    const sub = await client.subscribe(
      [{ type: 'pane.agent_status_changed', pane_id: created.root_pane.pane_id }],
      {
        onEvent: evt => {
          if (evt.event === 'pane.agent_status_changed') {
            seenStatuses.push(String(evt.data.agent_status));
          }
        }
      }
    );
    expect(sub.isConnected()).toBe(true);

    await client.agentPrompt({ target: 'ad-ses1', text: 'deploy staging' });
    await vi.waitFor(() => expect(seenStatuses).toContain('blocked'), { timeout: 2_000 });

    // Prompting while blocked returns agent_blocked error per Herdr v0.9.5 spec
    await expect(client.agentPrompt({ target: 'ad-ses1', text: 'another' })).rejects.toThrow(HerdrRpcError);

    // Unblock via agent.send_keys
    await client.agentSendKeys('ad-ses1', ['enter']);
    await vi.waitFor(() => expect(seenStatuses).toContain('done'), { timeout: 2_000 });

    const read = await client.agentRead({ target: 'ad-ses1', source: 'recent_unwrapped' });
    expect(read.text).toContain('Working on: deploy staging');
    expect(read.text).toContain('Approved and completed.');

    const probe = await probeHerdrHealth({
      socketPath,
      commandExists: () => true,
      readVersion: () => 'herdr 0.9.5'
    });
    expect(probe.reachable).toBe(true);
    expect(probe.serverVersion).toBe('0.9.5');
    expect(probe.activeAgentCount).toBe(1);

    sub.close();
    await client.paneClose(created.root_pane.pane_id);
    expect(await client.agentList()).toHaveLength(0);
  });

  it('auto-reconnects and reconciles via session.snapshot on events_lost and socket disconnect', async () => {
    server = new MockHerdrServer();
    const socketPath = await server.listen();
    const client = new HerdrSocketClient({ socketPath });

    const created = await client.workspaceCreate({ cwd: '/tmp/reconcile' });
    await client.agentStart({ name: 'ad-rec', kind: 'codex', pane_id: created.root_pane.pane_id });

    const reconciles: string[] = [];
    const sub = await client.subscribe(
      [{ type: 'pane.agent_status_changed', pane_id: created.root_pane.pane_id }],
      {
        reconnectDelayMs: 30,
        onEvent: () => undefined,
        onReconcile: (snapshot, reason) => {
          expect(snapshot.agents?.length).toBe(1);
          reconciles.push(reason);
        }
      }
    );

    server.helpers.emitEventsLost();
    await vi.waitFor(() => expect(reconciles).toContain('events_lost'), { timeout: 2_000 });

    server.helpers.dropSubscribers();
    await vi.waitFor(() => expect(reconciles).toContain('reconnect'), { timeout: 2_000 });

    sub.close();
  });

  it('bridges live terminal frames over socket fallback mode', async () => {
    server = new MockHerdrServer();
    const socketPath = await server.listen();
    const client = new HerdrSocketClient({ socketPath });
    const created = await client.workspaceCreate({ cwd: '/tmp/term' });
    await client.agentStart({ name: 'ad-term', kind: 'kimi', pane_id: created.root_pane.pane_id });
    server.helpers.appendOutput(created.root_pane.pane_id, '\x1b[32mKimi ready\x1b[0m');

    const outputs: string[] = [];
    const handle = attachHerdrTerminal({
      paneId: created.root_pane.pane_id,
      client,
      fallbackPollMs: 40,
      onFrame: frame => {
        if (frame.type === 'output' && frame.data) outputs.push(frame.data);
      }
    });
    expect(handle.transport).toBe('herdr-socket-fallback');

    await vi.waitFor(() => expect(outputs.join('')).toContain('Kimi ready'), { timeout: 2_000 });

    handle.write('hello terminal');
    await vi.waitFor(() => expect(outputs.join('')).toContain('hello terminal'), { timeout: 2_000 });

    handle.close();
  });

  it('decodes herdr v0.9.5 terminal.frame bytes and sends terminal.input bytes in CLI stream mode', async () => {
    const binDir = mkdtempSync(join(tmpdir(), 'herdr-cli-stream-'));
    const fakeBin = join(binDir, 'fake-herdr.mjs');
    writeFileSync(
      fakeBin,
      [
        `#!${process.execPath}`,
        'import readline from "node:readline";',
        'const banner = Buffer.from("\\x1b[32mREAL_HERDR_FRAME\\x1b[0m", "utf8").toString("base64");',
        'process.stdout.write(JSON.stringify({ type: "terminal.frame", encoding: "ansi", bytes: banner, width: 80, height: 24, full: true, seq: 1 }) + "\\n");',
        'const rl = readline.createInterface({ input: process.stdin });',
        'rl.on("line", line => {',
        '  const cmd = JSON.parse(line);',
        '  if (cmd.type === "terminal.input" && typeof cmd.bytes === "string") {',
        '    const text = Buffer.from(cmd.bytes, "base64").toString("utf8");',
        '    const reply = Buffer.from("ECHO:" + text, "utf8").toString("base64");',
        '    process.stdout.write(JSON.stringify({ type: "terminal.frame", encoding: "ansi", bytes: reply, seq: 2 }) + "\\n");',
        '  } else if (cmd.type === "terminal.resize" && cmd.cols && cmd.rows) {',
        '    const reply = Buffer.from(`RESIZE:${cmd.cols}x${cmd.rows}`, "utf8").toString("base64");',
        '    process.stdout.write(JSON.stringify({ type: "terminal.frame", encoding: "ansi", bytes: reply, seq: 3 }) + "\\n");',
        '  }',
        '});'
      ].join('\n')
    );
    chmodSync(fakeBin, 0o755);

    try {
      const outputs: string[] = [];
      const handle = attachHerdrTerminal({
        paneId: 'w1:p1',
        binaryPath: fakeBin,
        onFrame: frame => {
          if (frame.type === 'output' && frame.data) outputs.push(frame.data);
        }
      });
      expect(handle.transport).toBe('herdr-cli-stream');
      await vi.waitFor(() => expect(outputs.join('')).toContain('REAL_HERDR_FRAME'), { timeout: 2_000 });

      handle.write('ping-herdr');
      handle.resize(120, 40);
      await vi.waitFor(() => {
        const joined = outputs.join('');
        expect(joined).toContain('ECHO:ping-herdr');
        expect(joined).toContain('RESIZE:120x40');
      }, { timeout: 2_000 });

      handle.close();
    } finally {
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  it('reports isolationMode=custom for explicit socketPath and builds valid codex/antigravity CLI args', async () => {
    server = new MockHerdrServer();
    const socketPath = await server.listen();
    const probe = await probeHerdrHealth({
      socketPath,
      commandExists: () => true,
      readVersion: () => 'herdr 0.9.5'
    });
    expect(probe.isolationMode).toBe('custom');

    const codexArgs = buildHerdrAgentArgs({
      id: 'codex',
      command: 'codex',
      permissionMode: 'full-trust',
      model: 'gpt-5.4',
      reasoningEffort: 'high'
    });
    expect(codexArgs).toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(codexArgs).not.toContain('--full-auto');
    expect(codexArgs).toEqual(expect.arrayContaining(['--model', 'gpt-5.4', '-c', 'model_reasoning_effort="high"']));

    const agyArgs = buildHerdrAgentArgs({
      id: 'antigravity',
      command: 'agy',
      permissionMode: 'full-trust',
      model: 'gemini-3',
      reasoningEffort: 'xhigh'
    }, { resumeSessionId: 'conv-123' });
    expect(agyArgs).toEqual(['--dangerously-skip-permissions', '--conversation', 'conv-123', '--model', 'gemini-3', '--effort', 'xhigh']);
  });
});
