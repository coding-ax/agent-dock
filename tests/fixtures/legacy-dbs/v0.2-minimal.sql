-- AgentDock v0.2 minimal legacy SQLite snapshot
-- Missing incremental columns: engine, engine_meta, interrupt_intent, last_message_at,
-- output_plugins, orchestrator_*, custom_title, agent_title, tasks.final_text, tasks.origin,
-- and schedules.session_id has legacy NOT NULL constraint.

CREATE TABLE agent_configs (
  id TEXT PRIMARY KEY,
  json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  machine_id TEXT,
  name TEXT NOT NULL,
  cwd TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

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

CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  prompt TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE events (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  type TEXT NOT NULL,
  timestamp TEXT NOT NULL,
  data TEXT NOT NULL,
  raw TEXT
);

CREATE TABLE schedules (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  session_id TEXT NOT NULL,
  delivery TEXT NOT NULL,
  session_template TEXT,
  cron TEXT,
  run_at TEXT,
  timezone TEXT NOT NULL,
  prompt TEXT NOT NULL,
  enabled INTEGER NOT NULL,
  next_run_at TEXT,
  last_run_at TEXT,
  last_status TEXT,
  run_count INTEGER NOT NULL DEFAULT 0,
  created_by_session_id TEXT,
  extra TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE channel_mappings (
  id TEXT PRIMARY KEY,
  channel TEXT NOT NULL,
  external_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE configs (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

INSERT INTO projects (id, machine_id, name, cwd, created_at, updated_at)
VALUES ('proj_v02', 'local', 'Legacy Project', '/tmp/legacy-v02', '2026-02-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z');

INSERT INTO sessions (id, agent_id, state, cwd, model, protocol, run_id, error, created_at, updated_at)
VALUES ('ses_v02_1', 'claude', 'completed', '/tmp/legacy-v02', 'sonnet', 'acp', 'run_v02_1', NULL, '2026-02-01T01:00:00.000Z', '2026-02-01T01:05:00.000Z');

INSERT INTO tasks (id, session_id, prompt, status, created_at, updated_at)
VALUES ('task_v02_1', 'ses_v02_1', 'Check v0.2 deployment health', 'completed', '2026-02-01T01:00:00.000Z', '2026-02-01T01:05:00.000Z');

INSERT INTO events (id, session_id, sequence, type, timestamp, data, raw) VALUES
  ('ev_v02_1', 'ses_v02_1', 1, 'text', '2026-02-01T01:00:00.000Z', '{"role":"user","text":"Check v0.2 deployment health","taskId":"task_v02_1"}', NULL),
  ('ev_v02_2', 'ses_v02_1', 2, 'thinking', '2026-02-01T01:00:01.000Z', '{"text":"Checking "}', NULL),
  ('ev_v02_3', 'ses_v02_1', 3, 'thinking', '2026-02-01T01:00:02.000Z', '{"text":"pods..."}', NULL),
  ('ev_v02_4', 'ses_v02_1', 4, 'text', '2026-02-01T01:00:03.000Z', '{"role":"assistant","text":"All v0.2 "}', NULL),
  ('ev_v02_5', 'ses_v02_1', 5, 'text', '2026-02-01T01:00:04.000Z', '{"role":"assistant","text":"services healthy."}', NULL),
  ('ev_v02_6', 'ses_v02_1', 6, 'completed', '2026-02-01T01:00:05.000Z', '{"stopReason":"end_turn"}', NULL);

INSERT INTO schedules (id, name, session_id, delivery, session_template, cron, run_at, timezone, prompt, enabled, next_run_at, last_run_at, last_status, run_count, created_by_session_id, extra, created_at, updated_at)
VALUES ('sch_v02_1', 'Morning Check', 'ses_v02_1', 'session', NULL, '0 9 * * *', NULL, 'Asia/Singapore', 'Run morning check', 1, '2026-02-02T01:00:00.000Z', NULL, NULL, 0, 'ses_v02_1', NULL, '2026-02-01T01:00:00.000Z', '2026-02-01T01:00:00.000Z');
