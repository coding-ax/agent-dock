import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { AcpxAdapter } from '@agent-dock/agent-dock-acp-client';
import { AgentDockRuntime, buildSessionContextBridge } from '@agent-dock/agent-dock-runtime';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import { ACP_IDLE_ASYNC_EVENT_SOURCE, type AgentConfig } from '@agent-dock/agent-dock-shared';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const LEGACY_DBS_DIR = resolve(REPO_ROOT, 'tests/fixtures/legacy-dbs');
const SCRIPTED_ACP_AGENT = resolve(REPO_ROOT, 'tests/fixtures/scripted-acp-agent.mjs');
const storageRequire = createRequire(resolve(REPO_ROOT, 'packages/storage/package.json'));
const acpClientRequire = createRequire(resolve(REPO_ROOT, 'packages/acp-client/package.json'));
const BetterSqlite3 = storageRequire('better-sqlite3') as typeof import('better-sqlite3');

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

const dummyAgent: AgentConfig = {
  id: 'claude',
  name: 'Claude',
  command: process.execPath,
  args: [],
  protocol: 'acp',
  cwd: process.cwd(),
  env: {},
  permissionMode: 'full-trust',
  timeout: 30,
  capabilities: { pause: false, resume: true },
  builtin: false
};

async function buildLegacyDbFromSql(sqlFile: string): Promise<{ dir: string; dbPath: string }> {
  const dir = await mkdtemp(join(tmpdir(), `ad-l3a-${sqlFile.replace(/\W+/g, '-')}-`));
  tempDirs.push(dir);
  const dbPath = join(dir, 'legacy.db');
  const sql = readFileSync(join(LEGACY_DBS_DIR, sqlFile), 'utf8');
  const db = new BetterSqlite3(dbPath);
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
  return { dir, dbPath };
}

describe('L3-A: legacy SQLite migration, event replay & legacy acpx@0.20 session record compatibility', () => {
  it('migrates v0.2-minimal.sql idempotently, relaxes schedules.session_id NOT NULL & preserves historical data', async () => {
    const { dbPath } = await buildLegacyDbFromSql('v0.2-minimal.sql');

    // Pass 1: initial migration + runtime initialize
    const repos1 = createRepositories(dbPath);
    try {
      const runtime1 = new AgentDockRuntime(repos1, {
        probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true })
      });
      await runtime1.initialize([dummyAgent]);

      const session = await repos1.sessions.get('ses_v02_1');
      expect(session).toBeDefined();
      expect(session?.engine).toBe('acpx');
      expect(session?.orchestrationDepth).toBe(0);

      // schedules.session_id must now accept NULL (sessionless schedules)
      await repos1.schedules.save({
        id: 'sch_sessionless_new',
        name: 'Sessionless Schedule',
        sessionId: null,
        delivery: 'new_session',
        sessionTemplate: JSON.stringify({ agentId: 'claude', cwd: '/tmp' }),
        cron: '0 10 * * *',
        runAt: null,
        intervalMinutes: null,
        timezone: 'Asia/Singapore',
        prompt: 'Daily check',
        enabled: true,
        nextRunAt: '2026-12-28T02:00:00.000Z',
        lastRunAt: null,
        lastStatus: null,
        runCount: 0,
        createdBySessionId: null,
        extra: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      });
      const existingSchedule = await repos1.schedules.get('sch_v02_1');
      expect(existingSchedule?.name).toBe('Morning Check');
      expect((await repos1.schedules.get('sch_sessionless_new'))?.sessionId).toBeNull();

      // Replay events losslessly
      const compacted = await repos1.events.listCompacted('ses_v02_1');
      const thinkingText = compacted.filter(e => e.type === 'thinking').map(e => (e.data as any).text).join('');
      const answerText = compacted.filter(e => e.type === 'text' && (e.data as any).role !== 'user').map(e => (e.data as any).text).join('');
      expect(thinkingText).toBe('Checking pods...');
      expect(answerText).toBe('All v0.2 services healthy.');

      await runtime1.shutdown();
    } finally {
      repos1.close();
    }

    // Pass 2: reopening the migrated DB is 100% idempotent
    const repos2 = createRepositories(dbPath);
    try {
      const session = await repos2.sessions.get('ses_v02_1');
      expect(session?.engine).toBe('acpx');
      expect((await repos2.schedules.list()).length).toBe(2);
    } finally {
      repos2.close();
    }
  });

  it('migrates v0.3-mid.sql: scrubs #146 polluted agent_title, indexes turns, replays all query APIs & recovers crashed running task', async () => {
    const { dbPath } = await buildLegacyDbFromSql('v0.3-mid.sql');
    const repos = createRepositories(dbPath);
    try {
      const runtime = new AgentDockRuntime(repos, {
        probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true })
      });
      await runtime.initialize([dummyAgent]);

      // 1. Polluted agent_title was scrubbed on open while clean custom_title & clean agent_title remain untouched
      const polluted = await repos.sessions.get('ses_v03_polluted');
      expect(polluted?.agentTitle ?? null).toBeNull();

      const clean = await repos.sessions.get('ses_v03_clean');
      expect(clean?.customTitle).toBe('User Custom Name');
      expect(clean?.agentTitle).toBe('正常会话标题');

      // 2. Leftover running task from crash was recovered to interrupted(daemon_restart)
      const candidates = runtime.getStartupInterruptedTasks();
      expect(candidates.some(c => c.sessionId === 'ses_v03_clean' && c.taskId === 'task_v03_running')).toBe(true);
      expect((await repos.sessions.get('ses_v03_clean'))?.interruptIntent).toBe('daemon_restart');

      // 3. Full replay API parity across listCompacted, listCompactedRange, getTimelineEventsPage, getTurnsIndex, getTurnText & buildSessionContextBridge
      const compacted = await repos.events.listCompacted('ses_v03_polluted');
      expect(compacted.length).toBeGreaterThan(0);

      const compactedRange = await repos.events.listCompactedRange('ses_v03_polluted', { after: 0, before: 12, limit: 500 });
      const rangeAssistantText = compactedRange
        .filter(e => e.type === 'text' && (e.data as any).role !== 'user')
        .map(e => (e.data as any).text)
        .join(' | ');
      expect(rangeAssistantText).toContain('Singapore uses UTC+8 year round.');
      expect(rangeAssistantText).toContain('No, Singapore does not observe DST.');

      const timeline = await runtime.getTimelineEventsPage('ses_v03_polluted', { tailTurns: 2 });
      expect(timeline.events.length).toBeGreaterThan(0);

      const turnsIndex = await runtime.getTurnsIndex('ses_v03_polluted');
      expect(turnsIndex.totalTurns).toBe(2);

      const turn1Text = await runtime.getTurnText('ses_v03_polluted', 'task_v03_t1');
      expect(turn1Text).toBe('Singapore uses UTC+8 year round.');

      const tasks = await repos.tasks.listBySession('ses_v03_polluted');
      const bridge = buildSessionContextBridge(tasks);
      expect(bridge).toContain('Singapore uses UTC+8 year round.');
      expect(bridge).toContain('No, Singapore does not observe DST.');

      await runtime.shutdown();
    } finally {
      repos.close();
    }
  });

  it('migrates v0.4.49-recent.sql preserving unmanaged_background notice, acp_idle_async, Herdr engine_meta, boards, usage & recoveries', async () => {
    const { dbPath } = await buildLegacyDbFromSql('v0.4.49-recent.sql');
    const repos = createRepositories(dbPath);
    try {
      const acpxSession = await repos.sessions.get('ses_v0449_acpx');
      expect(acpxSession?.engine).toBe('acpx');

      const herdrSession = await repos.sessions.get('ses_v0449_herdr');
      expect(herdrSession?.engine).toBe('herder');
      expect(herdrSession?.engineMeta?.paneId).toBe('pane_449');
      expect(herdrSession?.engineCapabilities?.transcriptSidecarActive).toBe(true);

      const events = await repos.events.listCompacted('ses_v0449_acpx');
      expect(events.some(e => (e.data as any)?.systemNotice === 'unmanaged_background')).toBe(true);
      expect(events.some(e => (e.data as any)?.source === ACP_IDLE_ASYNC_EVENT_SOURCE)).toBe(true);

      const boards = await repos.boards.listBoards();
      expect(boards.some(b => b.id === 'board_449_1')).toBe(true);

      const usageSummary = await repos.usage.summary({});
      expect(usageSummary.totals.totalTokens).toBe(1550);

      const recoveries = await repos.taskRecoveries.list({ sessionId: 'ses_v0449_acpx' });
      expect(recoveries.some(r => r.id === 'trec_449_1')).toBe(true);
    } finally {
      repos.close();
    }
  });

  it('loads legacy acpx@0.20 acpx.session.v1 JSON record seamlessly and runs a real turn without bricking the session', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'ad-l3a-acpx-020-'));
    tempDirs.push(cwd);
    const stateDir = join(cwd, '.agentdock', 'acpx');
    await mkdir(stateDir, { recursive: true });

    const rawTemplate = readFileSync(join(LEGACY_DBS_DIR, 'acpx-0.20-legacy-session.json'), 'utf8');
    const scenarioLoadOkPath = join(cwd, 'scenario-load-ok.json');
    await writeFile(scenarioLoadOkPath, JSON.stringify({
      capabilities: { loadSession: true },
      configOptions: [
        { id: 'model', category: 'model', type: 'select', currentValue: 'sonnet', options: [{ value: 'sonnet', name: 'Sonnet' }] },
        { id: 'fast-mode', category: 'speed', type: 'select', currentValue: 'off', options: [{ value: 'off', name: 'Standard' }, { value: 'fast', name: 'Fast' }] }
      ],
      defaultTurn: { replyText: 'LegacyRecordOK:{{prompt}}' }
    }), 'utf8');

    const scenarioRejectLoadPath = join(cwd, 'scenario-reject-load.json');
    await writeFile(scenarioRejectLoadPath, JSON.stringify({
      capabilities: { loadSession: true },
      rejectUnknownLoad: true,
      configOptions: [
        { id: 'model', category: 'model', type: 'select', currentValue: 'sonnet', options: [{ value: 'sonnet', name: 'Sonnet' }] },
        { id: 'fast-mode', category: 'speed', type: 'select', currentValue: 'off', options: [{ value: 'off', name: 'Standard' }, { value: 'fast', name: 'Fast' }] }
      ],
      defaultTurn: { replyText: 'LegacyRecoveredOK:{{prompt}}' }
    }), 'utf8');

    const makeLegacyRecord = (recordId: string) => {
      const rec = JSON.parse(
        rawTemplate
          .replaceAll('__CWD__', cwd)
          .replaceAll('__STATE_DIR__', stateDir)
      );
      rec.acpxRecordId = recordId;
      rec.eventLog.active_path = join(stateDir, `${recordId}.stream.ndjson`);
      rec.agentCommand = `${process.execPath} ${SCRIPTED_ACP_AGENT}`;
      return rec;
    };

    const acpxRuntime = await import(pathToFileURL(acpClientRequire.resolve('acpx/runtime')).href);
    const store = acpxRuntime.createRuntimeStore({ stateDir });
    await store.save(makeLegacyRecord('legacy-acpx-020-session'));
    await store.save(makeLegacyRecord('legacy-acpx-020-stale-thread'));

    // 1. Store loads legacy record cleanly
    const loaded = await store.load('legacy-acpx-020-session');
    expect(loaded).toBeDefined();
    expect(loaded.schema).toBe('acpx.session.v1');
    expect(loaded.acpx?.session_options?.model).toBe('sonnet');

    // 2. Real AcpxAdapter opens the legacy acpx@0.20 session without bricking it, upgrades
    //    legacy fast-mode ('on' -> 'fast') & record schema (agentArgv), and executes a real turn.
    const texts: string[] = [];
    const adapter = new AcpxAdapter({
      id: 'codex',
      name: 'Codex',
      command: process.execPath,
      args: [SCRIPTED_ACP_AGENT],
      protocol: 'acp',
      cwd,
      env: { SCRIPTED_ACP_SCENARIO: scenarioLoadOkPath },
      model: 'sonnet',
      fastMode: true,
      permissionMode: 'full-trust',
      timeout: 15,
      capabilities: { pause: false, resume: true },
      builtin: false
    }, {
      sessionKey: 'legacy-acpx-020-session',
      onEvent: ev => { if (ev.type === 'text') texts.push(ev.data.text); }
    });

    try {
      await adapter.start();
      const afterStart = await store.load('legacy-acpx-020-session');
      expect(afterStart?.schema).toBe('acpx.session.v1');
      expect(Array.isArray(afterStart?.agentArgv)).toBe(true);
      await adapter.setFastMode(true);
      expect(await adapter.getFastModeStatus()).toEqual({ supported: true, enabled: true });

      await adapter.send('hello from upgraded runtime');
      expect(texts.join('')).toContain('LegacyRecordOK:hello from upgraded runtime');
    } finally {
      await adapter.stop({ discardSession: true });
    }

    // 3. When the upgraded agent rejects the stale legacy thread id (-32602 / unknown session),
    //    AcpxAdapter recovers automatically without bricking the session and completes the turn.
    const recoveredTexts: string[] = [];
    const staleAdapter = new AcpxAdapter({
      id: 'codex',
      name: 'Codex',
      command: process.execPath,
      args: [SCRIPTED_ACP_AGENT],
      protocol: 'acp',
      cwd,
      env: { SCRIPTED_ACP_SCENARIO: scenarioRejectLoadPath },
      model: 'sonnet',
      permissionMode: 'full-trust',
      timeout: 15,
      capabilities: { pause: false, resume: true },
      builtin: false
    }, {
      sessionKey: 'legacy-acpx-020-stale-thread',
      onEvent: ev => { if (ev.type === 'text') recoveredTexts.push(ev.data.text); }
    });

    try {
      await staleAdapter.start();
      await staleAdapter.send('recover stale thread');
      expect(recoveredTexts.join('')).toContain('LegacyRecoveredOK:recover stale thread');
    } finally {
      await staleAdapter.stop({ discardSession: true });
    }
  });
});
