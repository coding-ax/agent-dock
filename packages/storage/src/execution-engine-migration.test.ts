import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createRepositories } from './index.js';

describe('storage execution engine schema migration & persistence', () => {
  it('migrates legacy sessions table without engine/engine_meta and defaults existing rows to acpx', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentdock-engine-mig-'));
    const dbPath = join(dir, 'legacy.db');
    try {
      const legacy = new Database(dbPath);
      legacy.exec(`
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY,
          agent_id TEXT NOT NULL,
          state TEXT NOT NULL,
          cwd TEXT NOT NULL,
          model TEXT,
          protocol TEXT,
          run_id TEXT NOT NULL,
          error TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT INTO sessions (id, agent_id, state, cwd, protocol, run_id, created_at, updated_at)
        VALUES ('ses_legacy', 'claude', 'idle', '/tmp', 'acp', 'run_1', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      `);
      legacy.close();

      const repos = createRepositories(dbPath);
      try {
        const migrated = await repos.sessions.get('ses_legacy');
        expect(migrated).toBeDefined();
        expect(migrated?.engine).toBe('acpx');
        expect(migrated?.engineMeta).toBeUndefined();
        expect(migrated?.engineCapabilities).toMatchObject({
          engine: 'acpx',
          structuredTools: true,
          thinkingStream: true,
          interactiveApproval: true,
          dynamicModels: true,
          liveModelSwitch: true,
          usageMetrics: true,
          liveTerminalAttach: false,
          effectiveReadMode: 'acp'
        });
      } finally {
        repos.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists herder engine lock-in and narrow saveEngineMeta updates without stale-snapshot clobbering', async () => {
    const repos = createRepositories(':memory:');
    try {
      const stamp = '2026-11-28T12:00:00.000Z';
      await repos.sessions.save({
        id: 'ses_herder_1',
        agentId: 'codex',
        state: 'idle',
        cwd: '/tmp/project',
        protocol: 'pty',
        engine: 'herder',
        engineMeta: {
          paneId: 'pane_1',
          workspaceId: 'ws_1',
          agentKind: 'codex',
          transcriptSource: 'pty'
        },
        runId: 'run_h1',
        createdAt: stamp,
        updatedAt: stamp
      });

      const initial = await repos.sessions.get('ses_herder_1');
      expect(initial?.engine).toBe('herder');
      expect(initial?.engineMeta).toMatchObject({ paneId: 'pane_1', workspaceId: 'ws_1', transcriptSource: 'pty' });
      expect(initial?.engineCapabilities).toMatchObject({
        engine: 'herder',
        structuredTools: false,
        thinkingStream: false,
        interactiveApproval: false,
        liveModelSwitch: false,
        liveTerminalAttach: true,
        transcriptSidecarActive: false,
        effectiveReadMode: 'pty'
      });

      // Narrow update attaches JSONL transcript sidecar -> capabilities dynamically upgrade
      await repos.sessions.saveEngineMeta?.('ses_herder_1', {
        paneId: 'pane_1',
        workspaceId: 'ws_1',
        agentKind: 'codex',
        nativeSessionId: '01a1a206',
        transcriptSource: 'codex-jsonl',
        transcriptPath: '/tmp/rollout.jsonl'
      });

      // Stale full-row save trying to change engine or revert engineMeta must NOT clobber them
      await repos.sessions.save({
        ...initial!,
        state: 'completed',
        engine: 'acpx',
        engineMeta: { paneId: 'stale' }
      });

      const after = await repos.sessions.get('ses_herder_1');
      expect(after?.state).toBe('completed');
      expect(after?.engine).toBe('herder');
      expect(after?.engineMeta?.transcriptSource).toBe('codex-jsonl');
      expect(after?.engineMeta?.nativeSessionId).toBe('01a1a206');
      expect(after?.engineCapabilities).toMatchObject({
        engine: 'herder',
        structuredTools: true,
        thinkingStream: true,
        usageMetrics: true,
        liveModelSwitch: false,
        liveTerminalAttach: true,
        transcriptSidecarActive: true,
        effectiveReadMode: 'codex-jsonl'
      });
    } finally {
      repos.close();
    }
  });
});
