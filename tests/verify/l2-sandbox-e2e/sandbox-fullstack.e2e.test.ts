import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const DIST_CLI = resolve(REPO_ROOT, 'apps/server/dist/cli.js');
const SCRIPTED_ACP_AGENT = resolve(REPO_ROOT, 'tests/fixtures/scripted-acp-agent.mjs');
const REQUIRE_ARTIFACTS = process.env.VERIFY_REQUIRE_BUILD_ARTIFACTS === '1';

function getFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createNetServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      server.close(err => (err ? reject(err) : resolvePort(port)));
    });
  });
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 12_000, intervalMs = 50): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  throw new Error(`L2-B sandbox waitFor timed out after ${timeoutMs}ms`);
}

function buildIsolatedSandboxEnv(opts: {
  home: string;
  dbPath: string;
  larkBaseUrl: string;
}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  // Strip ALL inherited AgentDock daemon / session / desktop / port / db markers so we NEVER touch 4310 daemon
  for (const key of Object.keys(env)) {
    if (/^(?:AGENTDOCK_|AGENT_DOCK_)/i.test(key)) {
      delete env[key];
    }
  }
  const nodeBinDir = dirname(process.execPath);
  const minimalPath = process.platform === 'win32'
    ? process.env.PATH ?? nodeBinDir
    : `${nodeBinDir}:/usr/bin:/bin`;
  return {
    ...env,
    HOME: opts.home,
    PATH: minimalPath,
    AGENTDOCK_DISABLE_LARK_LISTENER: 'true',
    AGENTDOCK_WEB_AUTH: 'off',
    AGENTDOCK_DEV_SANDBOX: 'true',
    AGENTDOCK_ALLOW_REACTION_TEST: 'true',
    AGENTDOCK_ALLOW_MESSAGE_TEST: 'true',
    AGENTDOCK_DATABASE: opts.dbPath,
    AGENTDOCK_DATABASE_URL: opts.dbPath,
    AGENTDOCK_ACP_IDLE_DEBOUNCE_MS: '120',
    LARK_BASE_URL: opts.larkBaseUrl,
    LARK_APP_ID: 'cli_sandbox_mock',
    LARK_APP_SECRET: 'sec_sandbox_mock_secret_do_not_leak',
    LARK_CHAT_ID: 'oc_sandbox_chat'
  };
}

interface MockLarkCapture {
  url: string;
  method: string;
  body: any;
}

async function startMockLarkServer(): Promise<{ server: HttpServer; baseUrl: string; captures: MockLarkCapture[]; close: () => Promise<void> }> {
  const captures: MockLarkCapture[] = [];
  const server = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: any = raw;
      try { body = raw ? JSON.parse(raw) : {}; } catch { /* keep raw */ }
      captures.push({ url: req.url ?? '', method: req.method ?? '', body });

      res.setHeader('Content-Type', 'application/json');
      if ((req.url ?? '').includes('/auth/v3/tenant_access_token')) {
        res.end(JSON.stringify({ code: 0, msg: 'ok', tenant_access_token: 't-mock-token', expire: 7200 }));
        return;
      }
      if ((req.url ?? '').includes('/im/v1/messages')) {
        res.end(JSON.stringify({ code: 0, msg: 'ok', data: { message_id: `om_mock_${captures.length}`, chat_id: 'oc_sandbox_chat' } }));
        return;
      }
      res.end(JSON.stringify({ code: 0, msg: 'ok', data: {} }));
    });
  });

  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolveListen());
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    server,
    baseUrl: `http://127.0.0.1:${port}`,
    captures,
    close: () => new Promise<void>(done => server.close(() => done()))
  };
}

interface ParsedSseEvent {
  id?: string;
  event?: string;
  data: any;
}

function openSseReader(url: string) {
  const controller = new AbortController();
  const events: ParsedSseEvent[] = [];

  const ready = (async () => {
    const res = await fetch(url, {
      headers: { Accept: 'text/event-stream' },
      signal: controller.signal
    });
    if (!res.ok || !res.body) throw new Error(`SSE connect failed (${res.status}) for ${url}`);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    void (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split('\n\n');
          buffer = frames.pop() ?? '';
          for (const frame of frames) {
            const lines = frame.split('\n');
            let id: string | undefined;
            let event: string | undefined;
            const dataLines: string[] = [];
            for (const line of lines) {
              if (line.startsWith(':')) continue;
              if (line.startsWith('id:')) id = line.slice(3).trim();
              else if (line.startsWith('event:')) event = line.slice(6).trim();
              else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
            }
            if (dataLines.length > 0) {
              const joined = dataLines.join('\n');
              let parsed: any = joined;
              try { parsed = JSON.parse(joined); } catch { /* keep string */ }
              events.push({ id, event, data: parsed });
            }
          }
        }
      } catch {
        // Expected on AbortController.abort()
      }
    })();
  })();

  return {
    ready,
    events,
    close: () => controller.abort()
  };
}

describe('L2-B: isolated dist/cli.js fullstack sandbox E2E (HTTP / SSE / Steering / Permission / CLI / Mock Lark)', () => {
  it('verifies full compiled daemon lifecycle, Web assets, SSE after-resume, permission, steering, idle-async, CLI & Mock Lark with zero orphan processes', async () => {
    if (!existsSync(DIST_CLI)) {
      if (REQUIRE_ARTIFACTS) {
        throw new Error(`Missing built CLI artifact ${DIST_CLI}. Run "pnpm build" first.`);
      }
      return;
    }

    const root = await mkdtemp(join(tmpdir(), 'ad-l2b-sandbox-'));
    const home = join(root, 'home');
    const work = join(root, 'work');
    const dbPath = join(root, 'agentdock.db');
    const scenarioPath = join(root, 'scenario.json');
    const pidFile = join(root, 'acp-pids.txt');
    const triggerFile = join(root, 'acp-trigger.jsonl');
    mkdirSync(home, { recursive: true });
    mkdirSync(work, { recursive: true });

    await writeFile(scenarioPath, JSON.stringify({
      pidFilePath: pidFile,
      triggerFilePath: triggerFile,
      capabilities: { loadSession: true, steering: 'injected' },
      turns: [
        {
          match: 'turn-one-with-tool',
          updates: [
            { update: { sessionUpdate: 'tool_call', toolCallId: 'sb-tc-1', title: 'Inspect sandbox', kind: 'read', status: 'in_progress' } },
            { update: { sessionUpdate: 'tool_call_update', toolCallId: 'sb-tc-1', status: 'completed', rawOutput: 'sandbox-ok' } }
          ],
          replyText: 'Sandbox Turn 1 OK'
        },
        {
          match: 'turn-two-replay-check',
          replyText: 'Sandbox Turn 2 OK'
        },
        {
          match: 'sandbox-need-perm',
          requestPermission: { toolCallId: 'sb-perm-1', title: 'Approve sandbox edit', kind: 'edit' }
        },
        {
          match: 'sandbox-confirm-card',
          replyText: 'Please approve:\n<agentdock-confirm-action id="sb_confirm_1" title="Deploy sandbox release" risk="medium"><summary>Proceed with deployment?</summary></agentdock-confirm-action>'
        },
        {
          match: 'Deploy sandbox release',
          replyText: 'ConfirmApprovalReceived'
        },
        {
          match: 'sandbox-hold-steer',
          holdMs: 5_000,
          replyText: 'SteeredReply:{{steered}}'
        }
      ]
    }), 'utf8');

    const mockLark = await startMockLarkServer();
    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const env = buildIsolatedSandboxEnv({ home, dbPath, larkBaseUrl: mockLark.baseUrl });

    const runCli = (args: string[], timeout = 35_000) => spawnSync(process.execPath, [DIST_CLI, ...args], {
      cwd: work,
      env,
      encoding: 'utf8',
      timeout
    });

    let daemonPid: number | undefined;
    const stopSandbox = () => {
      try {
        runCli(['daemon', 'stop']);
      } catch { /* ignore */ }
      if (daemonPid && isPidAlive(daemonPid)) {
        try { process.kill(daemonPid, 'SIGKILL'); } catch { /* ignore */ }
      }
    };
    const onSignal = () => {
      stopSandbox();
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);

    const openReaders: Array<{ close: () => void }> = [];

    try {
      // 1. Start completely isolated compiled daemon (NEVER touches 4310 or user ~/.agentdock)
      const startRes = runCli([
        'daemon', 'start',
        '--port', String(port),
        '--local-only',
        '--database', dbPath,
        '--lark-base-url', mockLark.baseUrl
      ]);
      expect(startRes.status, `Sandbox daemon start failed (signal=${startRes.signal}, error=${startRes.error?.message}):\n${startRes.stdout}\n${startRes.stderr}`).toBe(0);
      await waitFor(async () => {
        try { return (await fetch(`${baseUrl}/health`)).status === 200; } catch { return false; }
      }, 15_000);

      // Capture sandbox daemon PID from status --json
      const statusBefore = runCli(['status', '--json']);
      expect(statusBefore.status).toBe(0);
      const statusJson = JSON.parse(statusBefore.stdout) as { running: boolean; pid?: number; address?: string };
      expect(statusJson.running).toBe(true);
      expect(statusJson.address).toContain(`:${port}`);
      daemonPid = statusJson.pid;
      expect(daemonPid).toBeGreaterThan(0);

      // 2. Pillar 1: Health & built Web static assets (/ + /assets/* + /pdfjs/*)
      const healthRes = await fetch(`${baseUrl}/health`);
      expect(healthRes.status).toBe(200);
      const htmlRes = await fetch(`${baseUrl}/`);
      expect(htmlRes.status).toBe(200);
      const indexHtml = await htmlRes.text();
      expect(indexHtml).toContain('<div id="root"');

      const jsAssetMatch = /src="(\/assets\/[^"]+\.js)"/.exec(indexHtml);
      expect(jsAssetMatch?.[1], 'index.html should reference a built JS chunk under /assets/').toBeTruthy();
      const chunkRes = await fetch(`${baseUrl}${jsAssetMatch![1]}`);
      expect(chunkRes.status).toBe(200);

      const pdfjsWasmDir = resolve(REPO_ROOT, 'apps/server/public/pdfjs/wasm');
      if (existsSync(pdfjsWasmDir)) {
        const wasmFile = readdirSync(pdfjsWasmDir).find(f => f.endsWith('.wasm') || f.endsWith('.js'));
        if (wasmFile) {
          const pdfRes = await fetch(`${baseUrl}/pdfjs/wasm/${wasmFile}`);
          expect(pdfRes.status).toBe(200);
        }
      }

      // 3. Pillar 2: Register Scripted Fake ACP agents (full-trust & ask) via HTTP
      const createAgent = async (id: string, permissionMode: 'full-trust' | 'ask') => {
        const res = await fetch(`${baseUrl}/api/agents`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id,
            name: `Sandbox ${id}`,
            command: process.execPath,
            args: [SCRIPTED_ACP_AGENT],
            protocol: 'acp',
            cwd: work,
            env: {
              SCRIPTED_ACP_SCENARIO: scenarioPath,
              SCRIPTED_ACP_PID_FILE: pidFile,
              SCRIPTED_ACP_TRIGGER_FILE: triggerFile
            },
            permissionMode,
            timeout: 20,
            capabilities: { pause: false, resume: true },
            builtin: false
          })
        });
        expect(res.status, `POST /api/agents failed: ${await res.clone().text()}`).toBe(200);
      };
      await createAgent('sandbox-acp', 'full-trust');
      await createAgent('sandbox-acp-ask', 'ask');

      // Create session + open live SSE stream
      const createSesRes = await fetch(`${baseUrl}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: 'sandbox-acp', cwd: work })
      });
      expect([200, 201]).toContain(createSesRes.status);
      const session = (await createSesRes.json()) as { id: string };
      expect(session.id).toBeTruthy();

      const sse1 = openSseReader(`${baseUrl}/api/sessions/${session.id}/stream?after=0`);
      openReaders.push(sse1);
      await sse1.ready;

      // Turn 1: streaming tool call + reply over SSE
      const send1Res = await fetch(`${baseUrl}/api/sessions/${session.id}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'turn-one-with-tool' })
      });
      expect([200, 202]).toContain(send1Res.status);

      await waitFor(() =>
        sse1.events.some(e => e.data?.type === 'tool_result' && e.data?.data?.id === 'sb-tc-1')
        && sse1.events.some(e => e.data?.type === 'completed')
      );
      const turn1MaxSeq = Math.max(...sse1.events.map(e => Number(e.id ?? e.data?.sequence ?? 0)));
      expect(turn1MaxSeq).toBeGreaterThan(0);
      sse1.close();

      // Turn 2 + SSE reconnect with ?after=turn1MaxSeq -> must NOT duplicate Turn 1 events
      const send2Res = await fetch(`${baseUrl}/api/sessions/${session.id}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'turn-two-replay-check' })
      });
      expect([200, 202]).toContain(send2Res.status);

      const sse2 = openSseReader(`${baseUrl}/api/sessions/${session.id}/stream?after=${turn1MaxSeq}`);
      openReaders.push(sse2);
      await sse2.ready;
      await waitFor(() =>
        sse2.events.some(e => e.data?.type === 'text' && String(e.data?.data?.text ?? '').includes('Sandbox Turn 2 OK'))
        && sse2.events.some(e => e.data?.type === 'completed')
      );
      expect(sse2.events.every(e => Number(e.data?.sequence ?? turn1MaxSeq + 1) > turn1MaxSeq)).toBe(true);
      expect(sse2.events.some(e => String(e.data?.data?.text ?? '').includes('Sandbox Turn 1 OK'))).toBe(false);

      // Mid-turn Steering over HTTP
      const holdSendRes = await fetch(`${baseUrl}/api/sessions/${session.id}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'sandbox-hold-steer', mode: 'queue' })
      });
      expect([200, 202]).toContain(holdSendRes.status);
      await waitFor(() => sse2.events.some(e => e.data?.type === 'thinking'));

      const queuedRes = await fetch(`${baseUrl}/api/sessions/${session.id}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'prioritize-sandbox-check', mode: 'queue' })
      });
      expect([200, 202]).toContain(queuedRes.status);
      const queuedBody = (await queuedRes.json()) as { task?: { id: string }; id?: string };
      const queuedTaskId = queuedBody.task?.id ?? queuedBody.id;
      expect(queuedTaskId).toBeTruthy();

      const steerRes = await fetch(`${baseUrl}/api/sessions/${session.id}/queue/${queuedTaskId}/steer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'mid-turn' })
      });
      expect(steerRes.status, `steer failed: ${await steerRes.clone().text()}`).toBe(200);
      const steerJson = (await steerRes.json()) as { steerOutcome?: string };
      expect(steerJson.steerOutcome).toBe('injected');

      await waitFor(() =>
        sse2.events.some(e => e.data?.type === 'text' && String(e.data?.data?.text ?? '').includes('SteeredReply:prioritize-sandbox-check'))
        && sse2.events.filter(e => e.data?.type === 'completed').length >= 2
      );

      // Idle Async update over live SSE after turn enters idle
      await new Promise(resolve => setTimeout(resolve, 150));
      appendFileSync(triggerFile, `${JSON.stringify({
        action: 'emit_update',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Sandbox idle async event delivered.' } }
      })}\n`, 'utf8');
      await waitFor(() =>
        sse2.events.some(e => e.data?.type === 'text' && e.data?.data?.source === 'acp_idle_async')
      , 15_000);
      sse2.close();

      // ACP permission request roundtrip + HTTP interactive confirm-action approval
      const permSesRes = await fetch(`${baseUrl}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: 'sandbox-acp-ask', cwd: work })
      });
      expect([200, 201]).toContain(permSesRes.status);
      const permSession = (await permSesRes.json()) as { id: string };
      const ssePerm = openSseReader(`${baseUrl}/api/sessions/${permSession.id}/stream?after=0`);
      openReaders.push(ssePerm);
      await ssePerm.ready;

      const permSendRes = await fetch(`${baseUrl}/api/sessions/${permSession.id}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'sandbox-need-perm' })
      });
      expect([200, 202]).toContain(permSendRes.status);
      await waitFor(() =>
        ssePerm.events.some(e => e.data?.type === 'text' && String(e.data?.data?.text ?? '').includes('Permission:selected:allow'))
        && ssePerm.events.some(e => e.data?.type === 'completed')
      );

      // Interactive approval card over HTTP (output-plugins confirm-action)
      const cardSendRes = await fetch(`${baseUrl}/api/sessions/${permSession.id}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'sandbox-confirm-card' })
      });
      expect([200, 202]).toContain(cardSendRes.status);
      await waitFor(() => ssePerm.events.filter(e => e.data?.type === 'completed').length >= 2);

      const confirmRes = await fetch(`${baseUrl}/api/sessions/${permSession.id}/output-plugins/confirm-action/interact`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          instanceId: 'sb_confirm_1',
          decision: 'confirm',
          title: 'Deploy sandbox release',
          comment: 'Approved by L2-B E2E'
        })
      });
      expect([200, 202], `confirm-action interact failed: ${await confirmRes.clone().text()}`).toContain(confirmRes.status);
      await waitFor(() =>
        ssePerm.events.some(e => e.data?.type === 'text' && String(e.data?.data?.text ?? '').includes('ConfirmApprovalReceived'))
      );
      const interactionsRes = await fetch(`${baseUrl}/api/sessions/${permSession.id}/output-plugins/interactions`);
      expect(interactionsRes.status).toBe(200);
      const interactionsJson = (await interactionsRes.json()) as { items: Array<{ instanceId: string }> };
      expect(interactionsJson.items.some(i => i.instanceId === 'sb_confirm_1')).toBe(true);
      ssePerm.close();

      // 4. Pillar 3: Real CLI subcommands against the running sandbox daemon
      const cfgInspect = runCli(['config', 'inspect', '--json']);
      expect(cfgInspect.status, cfgInspect.stderr).toBe(0);
      expect(cfgInspect.stdout).not.toContain('sec_sandbox_mock_secret_do_not_leak');
      expect(Array.isArray(JSON.parse(cfgInspect.stdout).entries)).toBe(true);

      const sesList = runCli(['session', 'list', '--json']);
      expect(sesList.status, sesList.stderr).toBe(0);
      expect(sesList.stdout).toContain(session.id);

      const sesShow = runCli(['session', 'show', session.id]);
      expect(sesShow.status, sesShow.stderr).toBe(0);
      expect(sesShow.stdout).toContain(session.id);

      const taskList = runCli(['task', 'list']);
      expect(taskList.status, taskList.stderr).toBe(0);

      const schedList = runCli(['schedule', 'list']);
      expect(schedList.status, schedList.stderr).toBe(0);

      const acpxVer = runCli(['acpx', '--version']);
      expect(acpxVer.status, acpxVer.stderr).toBe(0);
      expect(acpxVer.stdout.trim()).toMatch(/\d+\.\d+\.\d+/);

      // 5. Pillar 4: Mock Lark card formatting & HTTP delivery through local Mock Lark OpenAPI
      const larkSendRes = await fetch(`${baseUrl}/api/lark/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chatId: 'oc_sandbox_chat',
          taskName: 'Sandbox Verification Card',
          markdown: '### 验证结果\n\n| 层级 | 状态 |\n| --- | --- |\n| L2-B | 通过 |',
          state: 'completed'
        })
      });
      expect(larkSendRes.status, `POST /api/lark/send failed: ${await larkSendRes.clone().text()}`).toBe(200);
      const msgCapture = mockLark.captures.find(c => c.url.includes('/im/v1/messages'));
      expect(msgCapture).toBeDefined();
      expect(msgCapture?.body?.msg_type).toBe('interactive');
      expect(String(msgCapture?.body?.content ?? '')).toContain('Sandbox Verification Card');

      // 6. Pillar 5: Clean shutdown & zero orphan process check
      const stopRes = runCli(['daemon', 'stop']);
      expect(stopRes.status, stopRes.stderr).toBe(0);

      await waitFor(() => !isPidAlive(daemonPid!), 6_000);
      if (existsSync(pidFile)) {
        const acpPids = [...new Set(readFileSync(pidFile, 'utf8').split(/\r?\n/).map(Number).filter(p => p > 0))];
        await waitFor(() => acpPids.every(pid => !isPidAlive(pid)), 6_000);
      }

      const statusAfter = runCli(['status', '--json']);
      expect(statusAfter.status).toBe(0);
      expect(JSON.parse(statusAfter.stdout).running).toBe(false);
    } finally {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      for (const reader of openReaders) reader.close();
      stopSandbox();
      await mockLark.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);
});
