import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createRepositories } from '@agent-dock/agent-dock-storage';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const DIST_CLI = resolve(REPO_ROOT, 'apps/server/dist/cli.js');
const LEGACY_V03_SQL = resolve(REPO_ROOT, 'tests/fixtures/legacy-dbs/v0.3-mid.sql');
const storageRequire = createRequire(resolve(REPO_ROOT, 'packages/storage/package.json'));
const BetterSqlite3 = storageRequire('better-sqlite3') as typeof import('better-sqlite3');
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

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 10_000, intervalMs = 50): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  throw new Error(`L3-C coexistence waitFor timed out after ${timeoutMs}ms`);
}

function isolatedEnv(home: string, dbPath: string): NodeJS.ProcessEnv {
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

describe('L3-C: dual-instance coexistence isolation & upgrade backup/rollback integrity', () => {
  it('runs two independent compiled daemon instances on separate ports/DBs without db-lock or shutdown interference', async () => {
    if (!existsSync(DIST_CLI)) {
      if (REQUIRE_ARTIFACTS) {
        throw new Error(`Missing built CLI artifact ${DIST_CLI}. Run "pnpm build" first.`);
      }
      return;
    }

    const root = await mkdtemp(join(tmpdir(), 'ad-l3c-coexist-'));
    const instA = {
      home: join(root, 'a-home'),
      work: join(root, 'a-work'),
      db: join(root, 'a.db'),
      port: await getFreePort(),
      pid: undefined as number | undefined
    };
    const instB = {
      home: join(root, 'b-home'),
      work: join(root, 'b-work'),
      db: join(root, 'b.db'),
      port: await getFreePort(),
      pid: undefined as number | undefined
    };
    for (const dir of [instA.home, instA.work, instB.home, instB.work]) mkdirSync(dir, { recursive: true });

    const envA = isolatedEnv(instA.home, instA.db);
    const envB = isolatedEnv(instB.home, instB.db);

    const runCli = (work: string, env: NodeJS.ProcessEnv, args: string[], timeout = 35_000) => spawnSync(process.execPath, [DIST_CLI, ...args], {
      cwd: work,
      env,
      encoding: 'utf8',
      timeout
    });

    const cleanupAll = () => {
      try { runCli(instA.work, envA, ['daemon', 'stop']); } catch { /* ignore */ }
      try { runCli(instB.work, envB, ['daemon', 'stop']); } catch { /* ignore */ }
      for (const pid of [instA.pid, instB.pid]) {
        if (pid && isPidAlive(pid)) {
          try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
        }
      }
    };
    const onSignal = () => cleanupAll();
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);

    try {
      const startA = runCli(instA.work, envA, ['daemon', 'start', '--port', String(instA.port), '--local-only', '--database', instA.db]);
      expect(startA.status, `Instance A failed: ${startA.stdout}\n${startA.stderr}`).toBe(0);
      const startB = runCli(instB.work, envB, ['daemon', 'start', '--port', String(instB.port), '--local-only', '--database', instB.db]);
      expect(startB.status, `Instance B failed: ${startB.stdout}\n${startB.stderr}`).toBe(0);

      const statusA = JSON.parse(runCli(instA.work, envA, ['status', '--json']).stdout) as { running: boolean; pid?: number };
      const statusB = JSON.parse(runCli(instB.work, envB, ['status', '--json']).stdout) as { running: boolean; pid?: number };
      expect(statusA.running).toBe(true);
      expect(statusB.running).toBe(true);
      expect(statusA.pid).not.toBe(statusB.pid);
      instA.pid = statusA.pid;
      instB.pid = statusB.pid;

      // Both instances respond independently over HTTP
      expect((await fetch(`http://127.0.0.1:${instA.port}/health`)).status).toBe(200);
      expect((await fetch(`http://127.0.0.1:${instB.port}/health`)).status).toBe(200);

      // Stopping instance A MUST NOT disturb instance B
      const stopA = runCli(instA.work, envA, ['daemon', 'stop']);
      expect(stopA.status).toBe(0);
      await waitFor(() => !isPidAlive(instA.pid!), 6_000);

      expect(isPidAlive(instB.pid!)).toBe(true);
      expect((await fetch(`http://127.0.0.1:${instB.port}/health`)).status).toBe(200);

      // Now cleanly stop instance B and verify zero residual PIDs
      const stopB = runCli(instB.work, envB, ['daemon', 'stop']);
      expect(stopB.status).toBe(0);
      await waitFor(() => !isPidAlive(instB.pid!), 6_000);
    } finally {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      cleanupAll();
      await rm(root, { recursive: true, force: true });
    }
  }, 45_000);

  it('validates upgrade backup, forward-compatible additive read queries & full rollback restoration', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ad-l3c-rollback-'));
    try {
      const dbPath = join(dir, 'agentdock.db');
      const backupPath = join(dir, 'agentdock.db.pre-upgrade.bak');

      // 1. Seed pre-upgrade v0.3 database and take pre-upgrade backup
      const seed = new BetterSqlite3(dbPath);
      seed.exec(readFileSync(LEGACY_V03_SQL, 'utf8'));
      seed.close();
      copyFileSync(dbPath, backupPath);

      // 2. Open with upgraded repositories (runs schema migration & writes a new session with new columns)
      const repos = createRepositories(dbPath);
      try {
        await repos.sessions.save({
          id: 'ses_post_upgrade',
          agentId: 'claude',
          state: 'idle',
          cwd: '/tmp/post-upgrade',
          protocol: 'acp',
          engine: 'acpx',
          orchestratorMode: 'super',
          orchestrationDepth: 1,
          runId: 'run_post_1',
          createdAt: '2026-12-27T00:00:00.000Z',
          updatedAt: '2026-12-27T00:00:00.000Z'
        });
      } finally {
        repos.close();
      }

      // 3. Verify legacy read-only SQL queries still succeed on the migrated DB (additive columns non-breaking)
      const upgradedRaw = new BetterSqlite3(dbPath, { readonly: true });
      try {
        const legacyRows = upgradedRaw.prepare('SELECT id, agent_id, state, cwd, run_id FROM sessions ORDER BY id').all() as Array<{ id: string }>;
        expect(legacyRows.map(r => r.id)).toEqual(['ses_post_upgrade', 'ses_v03_clean', 'ses_v03_polluted']);
      } finally {
        upgradedRaw.close();
      }

      // 4. Simulate rollback: restore backup copy (clearing WAL/SHM sidecars) and verify exact pre-upgrade state
      for (const suffix of ['', '-wal', '-shm']) {
        await rm(`${dbPath}${suffix}`, { force: true });
      }
      copyFileSync(backupPath, dbPath);

      const restoredRaw = new BetterSqlite3(dbPath, { readonly: true });
      try {
        const rows = restoredRaw.prepare('SELECT id, agent_title FROM sessions ORDER BY id').all() as Array<{ id: string; agent_title: string | null }>;
        expect(rows).toHaveLength(2);
        expect(rows.map(r => r.id)).toEqual(['ses_v03_clean', 'ses_v03_polluted']);
      } finally {
        restoredRaw.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
