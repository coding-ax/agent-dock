-- AgentDock v0.3 mid-era legacy SQLite snapshot
-- Contains:
-- 1) #146 polluted agent_title from protocol envelope alongside clean titles & custom_title
-- 2) Unindexed token-level streaming events (no session_turns / session_turns_state tables yet)
-- 3) Leftover running task from unclean daemon crash

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  state TEXT NOT NULL,
  cwd TEXT NOT NULL,
  model TEXT,
  protocol TEXT,
  custom_title TEXT,
  agent_title TEXT,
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

CREATE TABLE configs (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

INSERT INTO sessions (id, agent_id, state, cwd, model, protocol, custom_title, agent_title, run_id, error, created_at, updated_at) VALUES
  ('ses_v03_polluted', 'claude', 'completed', '/tmp/legacy-v03', 'sonnet', 'acp', NULL, '[AgentDock 用户询问卡片协议] 仅在真正需要用户拍板时出卡', 'run_v03_1', NULL, '2026-06-10T02:00:00.000Z', '2026-06-10T02:10:00.000Z'),
  ('ses_v03_clean', 'claude', 'running', '/tmp/legacy-v03', 'sonnet', 'acp', 'User Custom Name', '正常会话标题', 'run_v03_2', NULL, '2026-06-10T03:00:00.000Z', '2026-06-10T03:05:00.000Z');

INSERT INTO tasks (id, session_id, prompt, sent_prompt, final_text, status, created_at, updated_at) VALUES
  ('task_v03_t1', 'ses_v03_polluted', 'Explain Singapore timezone offset', 'Explain Singapore timezone offset', 'Singapore uses UTC+8 year round.', 'completed', '2026-06-10T02:00:00.000Z', '2026-06-10T02:02:00.000Z'),
  ('task_v03_t2', 'ses_v03_polluted', 'Does it observe DST?', 'Does it observe DST?', 'No, Singapore does not observe DST.', 'completed', '2026-06-10T02:03:00.000Z', '2026-06-10T02:04:00.000Z'),
  ('task_v03_running', 'ses_v03_clean', 'Long migration interrupted by crash', 'Long migration interrupted by crash', NULL, 'running', '2026-06-10T03:00:00.000Z', '2026-06-10T03:05:00.000Z');

INSERT INTO events (id, session_id, sequence, type, timestamp, data, raw) VALUES
  ('ev_v03_1', 'ses_v03_polluted', 1, 'text', '2026-06-10T02:00:00.000Z', '{"role":"user","text":"Explain Singapore timezone offset","taskId":"task_v03_t1"}', NULL),
  ('ev_v03_2', 'ses_v03_polluted', 2, 'thinking', '2026-06-10T02:00:01.000Z', '{"text":"Checking "}', NULL),
  ('ev_v03_3', 'ses_v03_polluted', 3, 'thinking', '2026-06-10T02:00:02.000Z', '{"text":"SGT offset"}', NULL),
  ('ev_v03_4', 'ses_v03_polluted', 4, 'text', '2026-06-10T02:00:03.000Z', '{"role":"assistant","text":"Singapore "}', NULL),
  ('ev_v03_5', 'ses_v03_polluted', 5, 'text', '2026-06-10T02:00:04.000Z', '{"role":"assistant","text":"uses UTC+8 "}', NULL),
  ('ev_v03_6', 'ses_v03_polluted', 6, 'text', '2026-06-10T02:00:05.000Z', '{"role":"assistant","text":"year round."}', NULL),
  ('ev_v03_7', 'ses_v03_polluted', 7, 'completed', '2026-06-10T02:00:06.000Z', '{"stopReason":"end_turn"}', NULL),
  ('ev_v03_8', 'ses_v03_polluted', 8, 'text', '2026-06-10T02:03:00.000Z', '{"role":"user","text":"Does it observe DST?","taskId":"task_v03_t2"}', NULL),
  ('ev_v03_9', 'ses_v03_polluted', 9, 'text', '2026-06-10T02:03:01.000Z', '{"role":"assistant","text":"No, Singapore "}', NULL),
  ('ev_v03_10', 'ses_v03_polluted', 10, 'text', '2026-06-10T02:03:02.000Z', '{"role":"assistant","text":"does not observe DST."}', NULL),
  ('ev_v03_11', 'ses_v03_polluted', 11, 'completed', '2026-06-10T02:03:03.000Z', '{"stopReason":"end_turn"}', NULL),
  ('ev_v03_run_1', 'ses_v03_clean', 1, 'text', '2026-06-10T03:00:00.000Z', '{"role":"user","text":"Long migration interrupted by crash","taskId":"task_v03_running"}', NULL),
  ('ev_v03_run_2', 'ses_v03_clean', 2, 'text', '2026-06-10T03:04:00.000Z', '{"role":"assistant","text":"Step 1 in progress"}', NULL);
