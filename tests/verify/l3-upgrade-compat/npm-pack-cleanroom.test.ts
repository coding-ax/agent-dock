import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const SERVER_ROOT = resolve(REPO_ROOT, 'apps/server');
const DIST_CLI = resolve(SERVER_ROOT, 'dist/cli.js');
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

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 15_000, intervalMs = 60): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  throw new Error(`L3-B cleanroom waitFor timed out after ${timeoutMs}ms`);
}

function cleanroomEnv(home: string, dbPath: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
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
    HOME: home,
    PATH: minimalPath,
    AGENTDOCK_DISABLE_LARK_LISTENER: 'true',
    AGENTDOCK_WEB_AUTH: 'off',
    AGENTDOCK_DATABASE: dbPath,
    AGENTDOCK_DATABASE_URL: dbPath
  };
}

describe('L3-B: npm pack tarball audit & detached cleanroom install + real 1-turn daemon smoke', () => {
  it('packs @agent-dock/cli, audits tarball whitelist/denylist, installs detached in /tmp, probes vendored modules & runs 1 real ACP turn', async () => {
    if (!existsSync(DIST_CLI)) {
      if (REQUIRE_ARTIFACTS) {
        throw new Error(`Missing built CLI artifact ${DIST_CLI}. Run "pnpm build" first.`);
      }
      return;
    }

    // Verify prepack contract statically so --ignore-scripts here stays aligned with real npm publish
    const serverPkg = JSON.parse(readFileSync(resolve(SERVER_ROOT, 'package.json'), 'utf8')) as {
      version: string;
      scripts?: { prepack?: string };
    };
    expect(serverPkg.scripts?.prepack).toContain('build:packages');
    expect(serverPkg.scripts?.prepack).toContain('../web');
    expect(serverPkg.scripts?.prepack).toContain('pnpm build');

    // Detached directories strictly outside the git repository tree
    const packDir = await mkdtemp(join(tmpdir(), 'ad-pack-out-'));
    const cleanroom = await mkdtemp(join(tmpdir(), 'ad-cleanroom-'));
    const home = join(cleanroom, 'home');
    const work = join(cleanroom, 'work');
    const dbPath = join(cleanroom, 'cleanroom.db');
    const scenarioPath = join(cleanroom, 'scenario.json');
    const pidFile = join(cleanroom, 'acp-pids.txt');
    mkdirSync(home, { recursive: true });
    mkdirSync(work, { recursive: true });

    let daemonPid: number | undefined;
    let binPath = '';
    const env = cleanroomEnv(home, dbPath);

    const stopCleanroomDaemon = () => {
      if (binPath && existsSync(binPath)) {
        try {
          spawnSync(binPath, ['daemon', 'stop'], { cwd: work, env, encoding: 'utf8', timeout: 10_000 });
        } catch { /* ignore */ }
      }
      if (daemonPid && isPidAlive(daemonPid)) {
        try { process.kill(daemonPid, 'SIGKILL'); } catch { /* ignore */ }
      }
    };
    const onSignal = () => stopCleanroomDaemon();
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);

    try {
      // 1. Pack @agent-dock/cli into temp packDir (uses freshly built dist/ + public/)
      const packRes = spawnSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', packDir], {
        cwd: SERVER_ROOT,
        encoding: 'utf8',
        timeout: 60_000
      });
      expect(packRes.status, `npm pack failed:\n${packRes.stdout}\n${packRes.stderr}`).toBe(0);
      const packInfo = JSON.parse(packRes.stdout) as Array<{ filename: string }>;
      const tgzPath = join(packDir, packInfo[0]!.filename);
      expect(existsSync(tgzPath)).toBe(true);

      // 2. Audit tarball contents whitelist & denylist
      const tarList = spawnSync('tar', ['-tzf', tgzPath], { encoding: 'utf8', timeout: 15_000 });
      expect(tarList.status).toBe(0);
      const files = tarList.stdout.split(/\r?\n/).filter(Boolean);
      const fileSet = new Set(files);

      for (const required of [
        'package/dist/cli.js',
        'package/dist/vendor/lark-sdk.cjs',
        'package/dist/vendor/claude-agent-acp.mjs',
        'package/dist/vendor/codex-acp.mjs',
        'package/dist/agents/claude-acp.mjs',
        'package/dist/agents/codex-acp.mjs',
        'package/dist/agents/ssh-session-host.mjs',
        'package/dist/lark.proto',
        'package/public/index.html'
      ]) {
        expect(fileSet.has(required), `Tarball missing required release file: ${required}`).toBe(true);
      }
      expect(files.some(f => f.startsWith('package/public/pdfjs/')), 'Tarball missing package/public/pdfjs/ assets').toBe(true);

      // Forbidden leaks: src/, *.test.*, *.spec.*, .env
      const forbidden = files.filter(f =>
        f.startsWith('package/src/')
        || /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(f)
        || /(?:^|\/)\.env(?:\.|$)/.test(f)
      );
      expect(forbidden, `Tarball leaked forbidden files: ${forbidden.join(', ')}`).toEqual([]);

      // 3. Cleanroom npm install completely detached from workspace node_modules
      await writeFile(join(cleanroom, 'package.json'), JSON.stringify({ name: 'cleanroom-verify', private: true }), 'utf8');
      const installRes = spawnSync(
        'npm',
        ['install', '--omit=dev', '--no-audit', '--no-fund', '--prefer-offline', tgzPath],
        {
          cwd: cleanroom,
          env: {
            ...process.env,
            AGENT_DOCK_SKIP_NATIVE_CHECK: '1'
          },
          encoding: 'utf8',
          timeout: 180_000
        }
      );
      expect(installRes.status, `Cleanroom npm install failed:\n${installRes.stdout}\n${installRes.stderr}`).toBe(0);

      binPath = join(cleanroom, 'node_modules', '.bin', process.platform === 'win32' ? 'agent-dock.cmd' : 'agent-dock');
      expect(existsSync(binPath)).toBe(true);

      // 4. Cleanroom CLI binary smoke checks
      const runCleanCli = (args: string[], timeout = 35_000) => spawnSync(binPath, args, {
        cwd: work,
        env,
        encoding: 'utf8',
        timeout
      });

      const verRes = runCleanCli(['--version']);
      expect(verRes.status, verRes.stderr).toBe(0);
      expect(verRes.stdout.trim()).toBe(serverPkg.version);

      const helpRes = runCleanCli(['--help']);
      expect(helpRes.status, helpRes.stderr).toBe(0);
      expect(helpRes.stdout).toContain('Run the AgentDock local session server');

      const cfgRes = runCleanCli(['config', 'inspect', '--json']);
      expect(cfgRes.status, cfgRes.stderr).toBe(0);
      expect(Array.isArray(JSON.parse(cfgRes.stdout).entries)).toBe(true);

      const acpxVerRes = runCleanCli(['acpx', '--version']);
      expect(acpxVerRes.status, acpxVerRes.stderr).toBe(0);
      expect(acpxVerRes.stdout.trim()).toMatch(/\d+\.\d+\.\d+/);

      // 5. Detached vendored module load probe (proves zero fallback to workspace node_modules)
      const installedPkgRoot = join(cleanroom, 'node_modules', '@agent-dock', 'cli');
      const vendorProbe = spawnSync(process.execPath, [
        '--input-type=module',
        '-e',
        `
          import { existsSync } from 'node:fs';
          import { createRequire } from 'node:module';
          import { join } from 'node:path';
          const root = ${JSON.stringify(installedPkgRoot)};
          const req = createRequire(join(root, 'package.json'));
          const larkSdk = req(join(root, 'dist/vendor/lark-sdk.cjs'));
          const ws = new larkSdk.WSClient({
            appId: 'cli_cr',
            appSecret: 'sec_cr',
            wsConfig: { reconnectMaxAttempts: 2, reconnectBaseIntervalMs: 500, reconnectMaxIntervalMs: 2000, reconnectMultiplier: 2 }
          });
          if (typeof ws.reconnectDelayMs !== 'function' || ws.reconnectDelayMs(2, 500) !== 1000) {
            throw new Error('Vendored lark-sdk.cjs missing reconnect patch');
          }
          for (const f of ['dist/vendor/claude-agent-acp.mjs', 'dist/vendor/codex-acp.mjs']) {
            if (!existsSync(join(root, f))) throw new Error('Missing adjacent vendor: ' + f);
          }
          console.log('VENDOR_PROBE_OK');
        `
      ], { cwd: cleanroom, encoding: 'utf8', timeout: 10_000 });
      expect(vendorProbe.status, vendorProbe.stderr).toBe(0);
      expect(vendorProbe.stdout).toContain('VENDOR_PROBE_OK');

      // 6. Cleanroom end-to-end 1-turn real ACP execution through installed daemon
      await writeFile(scenarioPath, JSON.stringify({
        pidFilePath: pidFile,
        defaultTurn: { replyText: 'CleanroomTurnOK:{{prompt}}' }
      }), 'utf8');

      const port = await getFreePort();
      const baseUrl = `http://127.0.0.1:${port}`;
      const startRes = runCleanCli(['daemon', 'start', '--port', String(port), '--local-only', '--database', dbPath]);
      expect(startRes.status, `Cleanroom daemon start failed (signal=${startRes.signal}, error=${startRes.error?.message}):\n${startRes.stdout}\n${startRes.stderr}`).toBe(0);
      await waitFor(async () => {
        try { return (await fetch(`${baseUrl}/health`)).status === 200; } catch { return false; }
      }, 15_000);

      const statusRes = runCleanCli(['status', '--json']);
      expect(statusRes.status).toBe(0);
      const statusJson = JSON.parse(statusRes.stdout) as { running: boolean; pid?: number };
      expect(statusJson.running).toBe(true);
      daemonPid = statusJson.pid;
      expect(daemonPid).toBeGreaterThan(0);

      const regRes = await fetch(`${baseUrl}/api/agents`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'cleanroom-acp',
          name: 'Cleanroom ACP',
          command: process.execPath,
          args: [SCRIPTED_ACP_AGENT],
          protocol: 'acp',
          cwd: work,
          env: {
            SCRIPTED_ACP_SCENARIO: scenarioPath,
            SCRIPTED_ACP_PID_FILE: pidFile
          },
          permissionMode: 'full-trust',
          timeout: 20,
          capabilities: { pause: false, resume: true },
          builtin: false
        })
      });
      expect(regRes.ok).toBe(true);

      const sesRes = await fetch(`${baseUrl}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: 'cleanroom-acp', cwd: work })
      });
      expect(sesRes.ok).toBe(true);
      const session = (await sesRes.json()) as { id: string };

      const sendRes = await fetch(`${baseUrl}/api/sessions/${session.id}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'verify cleanroom' })
      });
      expect([200, 202]).toContain(sendRes.status);

      let lastTasksSnapshot = '';
      try {
        await waitFor(async () => {
          const tasksRes = await fetch(`${baseUrl}/api/sessions/${session.id}/tasks`);
          const tasks = (await tasksRes.json()) as Array<{ status: string; finalText?: string; error?: string }>;
          lastTasksSnapshot = JSON.stringify(tasks);
          return tasks.some(t =>
            t.status === 'completed'
            && (t.finalText ?? '').includes('CleanroomTurnOK:')
            && (t.finalText ?? '').includes('verify cleanroom')
          );
        }, 20_000);
      } catch (err) {
        const eventsRes = await fetch(`${baseUrl}/api/sessions/${session.id}/events?after=0`).catch(() => undefined);
        const eventsText = eventsRes ? await eventsRes.text().catch(() => '') : '';
        const logPath = join(work, '.agentdock', 'daemon', 'agentdock.log');
        const logText = existsSync(logPath) ? readFileSync(logPath, 'utf8').slice(-4000) : '(no daemon log)';
        throw new Error(`${err instanceof Error ? err.message : String(err)}\ntasks=${lastTasksSnapshot}\nevents=${eventsText.slice(0, 1500)}\nlog=${logText}`);
      }

      // Clean stop & assert zero orphan daemon / ACP processes
      const stopRes = runCleanCli(['daemon', 'stop']);
      expect(stopRes.status, stopRes.stderr).toBe(0);
      await waitFor(() => !isPidAlive(daemonPid!), 6_000);

      if (existsSync(pidFile)) {
        const acpPids = [...new Set(readFileSync(pidFile, 'utf8').split(/\r?\n/).map(Number).filter(p => p > 0))];
        await waitFor(() => acpPids.every(pid => !isPidAlive(pid)), 6_000);
      }
    } finally {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      stopCleanroomDaemon();
      await Promise.all([
        rm(packDir, { recursive: true, force: true }),
        rm(cleanroom, { recursive: true, force: true })
      ]);
    }
  }, 240_000);
});
