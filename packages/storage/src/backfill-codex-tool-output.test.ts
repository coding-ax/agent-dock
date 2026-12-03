import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
// @ts-expect-error plain ESM helper script
import { applyBackfill, collectBackfillPlan, loadTranscriptRecords } from '../scripts/backfill-codex-tool-output.mjs';

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'agentdock-backfill-'));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const transcript = (lines: unknown[]) => `${lines.map(line => JSON.stringify(line)).join('\n')}\n`;

function setup() {
  const root = tempDir();
  const transcripts = join(root, 'sessions');
  mkdirSync(join(transcripts, '2026', '12', '03'), { recursive: true });
  writeFileSync(join(transcripts, '2026', '12', '03', 'rollout.jsonl'), transcript([
    { type: 'session_meta', payload: { session_id: 'thread-1', cwd: '/repo' } },
    { type: 'event_msg', timestamp: '2026-12-03T10:00:00.000Z', payload: { type: 'item_completed', item: { type: 'CommandExecution', id: 'call_a', status: 'completed', aggregated_output: 'line 1\nline 2' } } },
    { type: 'event_msg', timestamp: '2026-12-03T10:00:01.000Z', payload: { type: 'item_completed', item: { type: 'CommandExecution', id: 'call_empty', status: 'completed', aggregated_output: '  \n' } } },
    { type: 'event_msg', timestamp: '2026-12-03T10:00:02.000Z', payload: { type: 'item_completed', item: { type: 'FileChange', id: 'call_file', status: 'completed' } } }
  ]));

  const dbPath = join(root, 'agentdock.db');
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, agent_id TEXT);
    CREATE TABLE events (id TEXT PRIMARY KEY, session_id TEXT, sequence INTEGER, type TEXT, timestamp TEXT, data TEXT);
  `);
  db.prepare('INSERT INTO sessions VALUES (?, ?)').run('ses_1', 'codex');
  const insert = db.prepare('INSERT INTO events VALUES (?, ?, ?, ?, ?, ?)');
  insert.run('ev_a', 'ses_1', 1, 'tool_result', '2026-12-03T10:00:00.000Z', JSON.stringify({ id: 'call_a', name: 'pwd' }));
  insert.run('ev_done', 'ses_1', 2, 'tool_result', '2026-12-03T10:00:00.000Z', JSON.stringify({ id: 'call_done', name: 'pwd', output: 'already' }));
  insert.run('ev_empty', 'ses_1', 3, 'tool_result', '2026-12-03T10:00:01.000Z', JSON.stringify({ id: 'call_empty', name: 'pwd' }));
  insert.run('ev_file', 'ses_1', 4, 'tool_result', '2026-12-03T10:00:02.000Z', JSON.stringify({ id: 'call_file', name: 'edit' }));
  insert.run('ev_missing', 'ses_1', 5, 'tool_result', '2026-12-03T10:00:03.000Z', JSON.stringify({ id: 'call_missing', name: 'pwd' }));
  db.close();
  return { root, transcripts, dbPath };
}

describe('backfill Codex tool output', () => {
  it('plans only empty command outputs with a unique transcript match', () => {
    const { transcripts, dbPath } = setup();
    const index = loadTranscriptRecords(transcripts);
    expect(index.files).toBe(1);
    expect(index.parseErrors).toBe(0);
    const plan = collectBackfillPlan(dbPath, index.records);
    expect(plan.candidates).toHaveLength(1);
    expect(plan.candidates[0]).toMatchObject({ eventId: 'ev_a', callId: 'call_a', output: 'line 1\nline 2' });
    expect(plan.stats).toMatchObject({
      emptyRows: 4,
      candidates: 1,
      skippedEmptyTranscript: 1,
      skippedNotCommand: 1,
      skippedNoTranscript: 1
    });
  });

  it('updates only the planned event and is idempotent', () => {
    const { transcripts, dbPath } = setup();
    const plan = collectBackfillPlan(dbPath, loadTranscriptRecords(transcripts).records);
    const first = applyBackfill(dbPath, plan.candidates, { backup: false });
    expect(first).toMatchObject({ updated: 1, skippedExisting: 0, skippedMissing: 0 });

    const db = new Database(dbPath, { readonly: true });
    const rows = db.prepare('SELECT id, data FROM events ORDER BY id').all() as Array<{ id: string; data: string }>;
    db.close();
    expect(JSON.parse(rows.find(row => row.id === 'ev_a')!.data).output).toBe('line 1\nline 2');
    expect(JSON.parse(rows.find(row => row.id === 'ev_done')!.data).output).toBe('already');
    expect(JSON.parse(rows.find(row => row.id === 'ev_empty')!.data).output).toBeUndefined();

    const secondPlan = collectBackfillPlan(dbPath, loadTranscriptRecords(transcripts).records);
    expect(secondPlan.candidates).toHaveLength(0);
    const second = applyBackfill(dbPath, plan.candidates, { backup: false });
    expect(second).toMatchObject({ updated: 0, skippedExisting: 1 });
  });
});
