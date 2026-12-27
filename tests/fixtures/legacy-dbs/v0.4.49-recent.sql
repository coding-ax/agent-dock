-- AgentDock v0.4.49 recent snapshot
-- Includes unmanaged_background systemNotice, acp_idle_async events, Herdr engine_meta,
-- boards, turn_usage, and task_recoveries.

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  state TEXT NOT NULL,
  interrupt_intent TEXT,
  cwd TEXT NOT NULL,
  model TEXT,
  reasoning_effort TEXT,
  fast_mode INTEGER,
  system_prompt TEXT,
  permission_mode TEXT DEFAULT 'full-trust',
  source TEXT,
  source_id TEXT,
  ssh_host TEXT,
  archived_at TEXT,
  protocol TEXT,
  engine TEXT DEFAULT 'acpx',
  engine_meta TEXT,
  last_message_at TEXT,
  custom_title TEXT,
  agent_title TEXT,
  pinned_at TEXT,
  ask_user_question_enabled INTEGER,
  output_plugins TEXT,
  orchestrator_mode TEXT,
  orchestration_depth INTEGER NOT NULL DEFAULT 0,
  orchestrator_max_depth INTEGER,
  run_id TEXT NOT NULL,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  prompt TEXT NOT NULL,
  sent_prompt TEXT,
  final_text TEXT,
  status TEXT NOT NULL,
  origin TEXT,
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

CREATE TABLE turn_usage (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  task_id TEXT,
  request_id TEXT,
  agent_id TEXT NOT NULL,
  cwd TEXT NOT NULL,
  model TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  thought_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL,
  duration_ms INTEGER,
  generation_ms INTEGER,
  ttft_ms INTEGER,
  source TEXT NOT NULL DEFAULT 'acp',
  created_at TEXT NOT NULL
);

CREATE TABLE boards (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  icon TEXT,
  is_default INTEGER NOT NULL DEFAULT 0,
  view_mode TEXT NOT NULL DEFAULT 'lanes',
  density TEXT NOT NULL DEFAULT 'compact',
  filter_json TEXT NOT NULL DEFAULT '{}',
  revision INTEGER NOT NULL DEFAULT 1,
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE task_recoveries (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  interrupted_task_id TEXT NOT NULL,
  root_task_id TEXT NOT NULL,
  original_prompt TEXT NOT NULL,
  original_origin TEXT,
  interrupt_reason TEXT NOT NULL DEFAULT 'daemon_restart',
  interrupted_at TEXT NOT NULL,
  detected_at TEXT NOT NULL,
  mode TEXT NOT NULL,
  status TEXT NOT NULL,
  skip_reason TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  recovery_task_id TEXT,
  decided_source TEXT,
  decided_by TEXT,
  decided_at TEXT,
  lark_app_id TEXT,
  lark_chat_id TEXT,
  lark_message_id TEXT,
  lark_card_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

INSERT INTO sessions (id, agent_id, state, cwd, model, protocol, engine, engine_meta, last_message_at, agent_title, run_id, created_at, updated_at) VALUES
  ('ses_v0449_acpx', 'antigravity', 'completed', '/tmp/v0449', 'gemini-pro', 'acp', 'acpx', NULL, '2026-12-25T10:00:00.000Z', 'Async Guard Session', 'run_449_1', '2026-12-25T09:50:00.000Z', '2026-12-25T10:00:00.000Z'),
  ('ses_v0449_herdr', 'codex', 'completed', '/tmp/v0449', 'gpt-5.4', 'pty', 'herder', '{"paneId":"pane_449","workspaceId":"ws_449","agentKind":"codex","transcriptSource":"codex-jsonl"}', '2026-12-25T10:05:00.000Z', 'Herdr Codex Session', 'run_449_2', '2026-12-25T10:01:00.000Z', '2026-12-25T10:05:00.000Z');

INSERT INTO tasks (id, session_id, prompt, sent_prompt, final_text, status, origin, created_at, updated_at) VALUES
  ('task_449_1', 'ses_v0449_acpx', 'Run background job', 'Run background job', 'Background job launched.', 'completed', NULL, '2026-12-25T09:50:00.000Z', '2026-12-25T09:55:00.000Z');

INSERT INTO events (id, session_id, sequence, type, timestamp, data, raw) VALUES
  ('ev_449_1', 'ses_v0449_acpx', 1, 'text', '2026-12-25T09:50:00.000Z', '{"role":"user","text":"Run background job","taskId":"task_449_1"}', NULL),
  ('ev_449_2', 'ses_v0449_acpx', 2, 'text', '2026-12-25T09:51:00.000Z', '{"role":"assistant","text":"Background job launched."}', NULL),
  ('ev_449_3', 'ses_v0449_acpx', 3, 'text', '2026-12-25T09:51:01.000Z', '{"role":"assistant","text":"> **⚠ AgentDock 后台任务提醒**：检测到未由 AgentDock 托管的后台进程。","systemNotice":"unmanaged_background"}', NULL),
  ('ev_449_4', 'ses_v0449_acpx', 4, 'completed', '2026-12-25T09:51:02.000Z', '{"stopReason":"end_turn"}', NULL),
  ('ev_449_5', 'ses_v0449_acpx', 5, 'text', '2026-12-25T09:55:00.000Z', '{"role":"assistant","text":"后台构建已完成。","source":"acp_idle_async","outcome":"completed"}', NULL);

INSERT INTO turn_usage (id, session_id, task_id, agent_id, cwd, model, input_tokens, output_tokens, total_tokens, duration_ms, source, created_at)
VALUES ('tu_449_1', 'ses_v0449_acpx', 'task_449_1', 'antigravity', '/tmp/v0449', 'gemini-pro', 1200, 350, 1550, 4200, 'acp', '2026-12-25T09:51:02.000Z');

INSERT INTO boards (id, name, description, is_default, created_at, updated_at)
VALUES ('board_449_1', 'Release Board', 'v0.4.49 board', 1, '2026-12-25T09:00:00.000Z', '2026-12-25T09:00:00.000Z');

INSERT INTO task_recoveries (id, session_id, interrupted_task_id, root_task_id, original_prompt, interrupt_reason, interrupted_at, detected_at, mode, status, created_at, updated_at)
VALUES ('trec_449_1', 'ses_v0449_acpx', 'task_449_old', 'task_449_old', 'Old interrupted job', 'daemon_restart', '2026-12-25T09:00:00.000Z', '2026-12-25T09:01:00.000Z', 'prompt', 'pending', '2026-12-25T09:01:00.000Z', '2026-12-25T09:01:00.000Z');
