#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

const DEFAULT_DB = join(homedir(), '.agentdock', 'agentdock.db');
const DEFAULT_TRANSCRIPTS = join(homedir(), '.codex', 'sessions');

const usage = `Usage: node scripts/backfill-codex-tool-output.mjs [options]

Backfill empty AgentDock Codex tool_result outputs from local Codex transcripts.
Dry-run is the default; pass --apply to write after a sqlite3 .backup snapshot.

Options:
  --db <path>           AgentDock SQLite database (default: ~/.agentdock/agentdock.db)
  --transcripts <dir>   Codex transcript root (default: ~/.codex/sessions)
  --report <path>       Write the JSON dry-run/report here
  --apply               Back up the database and write matching outputs
  -h, --help            Show this help`;

export function parseArgs(argv) {
  const options = { db: DEFAULT_DB, transcripts: DEFAULT_TRANSCRIPTS, report: undefined, apply: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--apply') options.apply = true;
    else if (arg === '--db') options.db = argv[++index];
    else if (arg === '--transcripts') options.transcripts = argv[++index];
    else if (arg === '--report') options.report = argv[++index];
    else if (arg === '-h' || arg === '--help') options.help = true;
    else throw new Error(`Unknown option: ${arg}`);
  }
  return options;
}

function walkJsonl(root, out = []) {
  if (!existsSync(root)) return out;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) walkJsonl(path, out);
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) out.push(path);
  }
  return out;
}

function outputOf(item) {
  if (!item || typeof item !== 'object') return undefined;
  if (item.aggregated_output !== undefined) return item.aggregated_output;
  if (item.output !== undefined) return item.output;
  if (item.type === 'McpToolCall') return item.result;
  return undefined;
}

/**
 * Index every item_completed by call id. Codex call ids are globally unique in the
 * local transcript corpus (verified 2026-12-03: 38,232 records, 0 duplicate ids),
 * so a call id is enough to match an AgentDock tool_result without guessing by time.
 */
export function loadTranscriptRecords(root) {
  const records = new Map();
  let files = 0;
  let lines = 0;
  let parseErrors = 0;
  for (const file of walkJsonl(root)) {
    files += 1;
    let meta;
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      lines += 1;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        parseErrors += 1;
        continue;
      }
      if (entry.type === 'session_meta') {
        meta = entry.payload;
        continue;
      }
      if (entry.type !== 'event_msg' || entry.payload?.type !== 'item_completed') continue;
      const item = entry.payload.item;
      if (!item?.id) continue;
      const list = records.get(item.id) ?? [];
      list.push({
        callId: item.id,
        type: item.type,
        output: outputOf(item),
        status: item.status,
        timestamp: entry.timestamp,
        file,
        cwd: meta?.cwd
      });
      records.set(item.id, list);
    }
  }
  return { records, files, lines, parseErrors };
}

function isEmptyOutput(value) {
  return value === undefined || value === null || (typeof value === 'string' && value.trim() === '');
}

/**
 * Build a dry-run plan without touching the database. Only command executions
 * with a non-empty transcript output are eligible; anything ambiguous is skipped.
 */
export function collectBackfillPlan(dbPath, records) {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  db.pragma('busy_timeout = 10000');
  const rows = db.prepare(`
    SELECT e.id, e.session_id, e.sequence, e.timestamp, e.data
    FROM events e JOIN sessions s ON s.id = e.session_id
    WHERE s.agent_id = 'codex' AND e.type = 'tool_result'
      AND (json_extract(e.data, '$.output') IS NULL
           OR trim(CAST(json_extract(e.data, '$.output') AS TEXT)) = '')
    ORDER BY e.session_id, e.sequence
  `).all();
  db.close();

  const stats = {
    emptyRows: rows.length,
    candidates: 0,
    skippedNoCallId: 0,
    skippedNoTranscript: 0,
    skippedEmptyTranscript: 0,
    skippedAmbiguous: 0,
    skippedNotCommand: 0,
    byType: {},
    bySession: {}
  };
  const candidates = [];
  for (const row of rows) {
    let data;
    try {
      data = JSON.parse(row.data);
    } catch {
      stats.skippedNoCallId += 1;
      continue;
    }
    const callId = typeof data?.id === 'string' ? data.id : undefined;
    if (!callId) {
      stats.skippedNoCallId += 1;
      continue;
    }
    const matches = records.get(callId) ?? [];
    if (!matches.length) {
      stats.skippedNoTranscript += 1;
      continue;
    }
    const commandMatches = matches.filter(match => match.type === 'CommandExecution');
    if (!commandMatches.length) {
      stats.skippedNotCommand += 1;
      continue;
    }
    const withOutput = commandMatches.filter(match => !isEmptyOutput(match.output));
    if (!withOutput.length) {
      stats.skippedEmptyTranscript += 1;
      continue;
    }
    const outputs = new Set(withOutput.map(match => String(match.output)));
    if (outputs.size > 1) {
      stats.skippedAmbiguous += 1;
      continue;
    }
    const match = withOutput[0];
    const output = String(match.output);
    stats.candidates += 1;
    stats.byType[match.type] = (stats.byType[match.type] ?? 0) + 1;
    stats.bySession[row.session_id] = (stats.bySession[row.session_id] ?? 0) + 1;
    candidates.push({
      eventId: row.id,
      sessionId: row.session_id,
      sequence: row.sequence,
      timestamp: row.timestamp,
      callId,
      output,
      transcript: { type: match.type, timestamp: match.timestamp, file: match.file, status: match.status }
    });
  }
  return { candidates, stats };
}

export function backupDatabase(dbPath) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const backupPath = `${dbPath}.bak.codex-output-${stamp}`;
  execFileSync('sqlite3', [dbPath, `.backup ${backupPath}`], { stdio: 'inherit' });
  const sourceSize = statSync(dbPath).size;
  const backupSize = statSync(backupPath).size;
  if (!backupSize || backupSize < sourceSize * 0.5) {
    throw new Error(`Backup looks invalid: source=${sourceSize} backup=${backupSize}`);
  }
  return { backupPath, sourceSize, backupSize };
}

export function applyBackfill(dbPath, candidates, { backup = true } = {}) {
  const backupInfo = backup ? backupDatabase(dbPath) : undefined;
  const db = new Database(dbPath);
  db.pragma('busy_timeout = 10000');
  const read = db.prepare('SELECT data FROM events WHERE id = ? AND type = \'tool_result\'');
  const update = db.prepare('UPDATE events SET data = ? WHERE id = ? AND type = \'tool_result\'');
  let updated = 0;
  let skippedExisting = 0;
  let skippedMissing = 0;
  const write = db.transaction(() => {
    for (const candidate of candidates) {
      const row = read.get(candidate.eventId);
      if (!row) {
        skippedMissing += 1;
        continue;
      }
      let data;
      try {
        data = JSON.parse(row.data);
      } catch {
        skippedMissing += 1;
        continue;
      }
      if (!isEmptyOutput(data?.output)) {
        skippedExisting += 1;
        continue;
      }
      data.output = candidate.output;
      update.run(JSON.stringify(data), candidate.eventId);
      updated += 1;
    }
  });
  write();
  db.close();
  return { ...backupInfo, updated, skippedExisting, skippedMissing };
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(usage);
    return;
  }
  if (!existsSync(options.db)) throw new Error(`Database not found: ${options.db}`);
  const transcriptIndex = loadTranscriptRecords(options.transcripts);
  const plan = collectBackfillPlan(options.db, transcriptIndex.records);
  const report = {
    generatedAt: new Date().toISOString(),
    mode: options.apply ? 'apply' : 'dry-run',
    db: options.db,
    transcripts: {
      root: options.transcripts,
      files: transcriptIndex.files,
      lines: transcriptIndex.lines,
      parseErrors: transcriptIndex.parseErrors,
      records: transcriptIndex.records.size
    },
    stats: plan.stats,
    candidates: plan.candidates.length,
    sample: plan.candidates.slice(0, 10)
  };
  if (!options.apply) {
    console.log(JSON.stringify(report, null, 2));
    if (options.report) writeFileSync(options.report, `${JSON.stringify(report, null, 2)}\n`);
    return;
  }
  const result = applyBackfill(options.db, plan.candidates);
  report.result = result;
  console.log(JSON.stringify(report, null, 2));
  if (options.report) writeFileSync(options.report, `${JSON.stringify(report, null, 2)}\n`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
