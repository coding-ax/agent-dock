import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentDockRuntime } from '@agent-dock/agent-dock-runtime';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import type { AgentEvent, Session, TaskRecord } from '@agent-dock/agent-dock-shared';
import { buildApp } from '../app.js';
import { runSessionExport, streamSessionExport } from '../session-cli.js';
import { issueSessionToken } from '../web-access.js';
import {
  createReposTraceDataSource,
  createTraceRedactor,
  exportTraceToString,
  REDACTED_PRIVATE_KEY,
  REDACTED_VALUE,
  TRACE_EXPORT_FORMAT_ID,
  TRACE_EXPORT_SCHEMA_VERSION
} from './index.js';

const FIXED_NOW = '2026-12-01T08:00:00.000Z';

describe('trace export redaction', () => {
  it('redacts tokens, auth headers, cookies, app secrets, env vars, credentialed URLs, private keys, and nested payloads while preserving diagnostic metadata', () => {
    const bareConfigSecret = 'BareRandomLarkSecret998877';
    const redactor = createTraceRedactor([bareConfigSecret]);

    const sensitivePayload = {
      prompt: [
        'Inspect https://alice:SuperPass!@git.internal.local/org/repo.git',
        'Web link: http://127.0.0.1:4310/sessions/ses_1?t=eyJ2IjoxLCJrIjoic2Vzc2lvbiJ9.abcdef1234567890abcdef1234567890',
        'Download: https://cdn.example.com/a.png?access_token=feishu_tok_987654321&token=my_tok_112233',
        'Curl: curl -H "Authorization: Bearer my_bearer_token_999" -H "Cookie: agentdock_web=cookie_val_abc; sid=sid_xyz" -u admin:pw123 https://api.example.com/v1',
        'Tokens: v1.AbCdEfGhIjKlMnOpQrStUvWxYz0123456789 sk-proj-1234567890abcdefghijklmnop ghp_1234567890abcdefghijklmnop123456 t-g1049abcdefghijklmno123456 cli_secret_abcdef123456',
        `Bare secret leak: ${bareConfigSecret}`,
        'Env: LARK_APP_SECRET=lark_sec_778899 OPENAI_API_KEY="sk-ant-abcdef1234567890abcdef" agentdock_group_tools_token=v1.group_secret_1234567890abcdef',
        'Error code: ERR_AUTH_EXPIRED (HTTP 401)'
      ].join('\n'),
      nestedTool: {
        name: 'http_fetch',
        input: {
          url: 'https://bot:secretpw@open.feishu.cn/open-apis/im/v1/messages?token=qs_tok_1234',
          headers: {
            Authorization: 'Bearer nested_bearer_777',
            Cookie: 'agentdock_web_session=sess_cookie_999',
            'Set-Cookie': ['agentdock_web=set_cookie_val; HttpOnly; Path=/'],
            'X-Api-Key': 'raw_x_api_key_value',
            'Content-Type': 'application/json'
          },
          headerList: [
            { name: 'Authorization', value: 'raw_header_pair_secret' },
            { name: 'X-Trace-Id', value: 'trace_public_123' }
          ],
          env: {
            APP_SECRET: 'env_app_secret_val',
            CLI_SECRET: 'env_cli_secret_val',
            NODE_ENV: 'production'
          },
          credentials: {
            user: 'svc',
            password: 'nested_password_val'
          },
          attachments: [
            {
              name: 'logs.txt',
              url: 'https://files.internal/logs.txt?t=att_token_abc&sig=att_sig_xyz',
              headers: { Authorization: 'Bearer att_bearer_555' },
              mimeType: 'text/plain',
              size: 2048
            }
          ]
        },
        output: JSON.stringify({
          errorCode: 'ERR_UPSTREAM_401',
          appSecret: 'inline_json_app_secret_123',
          rawHeader: 'Set-Cookie: sid=inline_set_cookie_888; HttpOnly',
          keyBlock: '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAsecretkeydata\n-----END RSA PRIVATE KEY-----',
          inputTokens: 1234,
          outputTokens: 567
        })
      },
      usage: {
        inputTokens: 1500,
        outputTokens: 420,
        totalTokens: 1920,
        cacheReadTokens: 100
      }
    };

    const result = redactor.redactValue(sensitivePayload);
    const serialized = JSON.stringify(result);

    // None of the sensitive secret values may remain anywhere in output
    const forbiddenSecrets = [
      'SuperPass!',
      'eyJ2IjoxLCJrIjoic2Vzc2lvbiJ9',
      'abcdef1234567890abcdef1234567890',
      'feishu_tok_987654321',
      'my_tok_112233',
      'my_bearer_token_999',
      'cookie_val_abc',
      'sid_xyz',
      'admin:pw123',
      'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789',
      'sk-proj-1234567890abcdefghijklmnop',
      'ghp_1234567890abcdefghijklmnop123456',
      't-g1049abcdefghijklmno123456',
      'cli_secret_abcdef123456',
      bareConfigSecret,
      'lark_sec_778899',
      'sk-ant-abcdef1234567890abcdef',
      'group_secret_1234567890abcdef',
      'secretpw',
      'qs_tok_1234',
      'nested_bearer_777',
      'sess_cookie_999',
      'set_cookie_val',
      'raw_x_api_key_value',
      'raw_header_pair_secret',
      'env_app_secret_val',
      'env_cli_secret_val',
      'nested_password_val',
      'att_token_abc',
      'att_sig_xyz',
      'att_bearer_555',
      'inline_json_app_secret_123',
      'inline_set_cookie_888',
      'MIIEowIBAAKCAQEAsecretkeydata'
    ];
    for (const secret of forbiddenSecrets) {
      expect(serialized, `secret leaked: ${secret}`).not.toContain(secret);
    }

    expect(serialized).toContain(REDACTED_VALUE);
    expect(serialized).toContain(REDACTED_PRIVATE_KEY);
    expect(serialized).not.toContain('[REDACTED]]');
    expect(redactor.count).toBeGreaterThan(20);

    // Non-secret diagnostic metadata and error codes MUST remain intact
    expect(result.prompt).toContain('ERR_AUTH_EXPIRED');
    expect(result.prompt).toContain('HTTP 401');
    expect(result.nestedTool.input.headers['Content-Type']).toBe('application/json');
    expect(result.nestedTool.input.headerList[1]!.value).toBe('trace_public_123');
    expect(result.nestedTool.input.env.NODE_ENV).toBe('production');
    expect(result.nestedTool.input.attachments[0]!.name).toBe('logs.txt');
    expect(result.nestedTool.input.attachments[0]!.size).toBe(2048);
    expect(result.nestedTool.output).toContain('ERR_UPSTREAM_401');
    expect(result.usage).toEqual({
      inputTokens: 1500,
      outputTokens: 420,
      totalTokens: 1920,
      cacheReadTokens: 100
    });
  });

  it('redacts instance-scoped hashed AgentDock cookie names in text, URLs, and object fields (#78)', () => {
    const redactor = createTraceRedactor();
    const payload = {
      log: [
        'agentdock_web_a1b2c3d4=inst_master_secret_val; agentdock_web_session_deadbeef=inst_session_secret_val',
        'https://dock.example.com/debug?agentdock_web_a1b2c3d4=qs_master_val&agentdock_web_session_deadbeef=qs_sess_val'
      ].join('\n'),
      agentdock_web_a1b2c3d4: 'obj_master_val',
      agentdock_web_session_deadbeef: 'obj_session_val',
      jsonInline: '{"agentdock_web_0123abcd":"inline_master_val","agentdock_web_session_89ef0123":"inline_session_val"}'
    };

    const result = redactor.redactValue(payload);
    const serialized = JSON.stringify(result);

    for (const leaked of [
      'inst_master_secret_val',
      'inst_session_secret_val',
      'qs_master_val',
      'qs_sess_val',
      'obj_master_val',
      'obj_session_val',
      'inline_master_val',
      'inline_session_val'
    ]) {
      expect(serialized).not.toContain(leaked);
    }
    expect(result.agentdock_web_a1b2c3d4).toBe(REDACTED_VALUE);
    expect(result.agentdock_web_session_deadbeef).toBe(REDACTED_VALUE);
    expect(result.log).toContain(`agentdock_web_a1b2c3d4=${REDACTED_VALUE}`);
    expect(result.log).toContain(`agentdock_web_session_deadbeef=${REDACTED_VALUE}`);
  });
});

describe('trace export engine, Web API & CLI integration', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function makeTempDb() {
    const dir = mkdtempSync(join(tmpdir(), 'agentdock-trace-export-'));
    tempDirs.push(dir);
    return { dir, database: join(dir, 'agentdock.db') };
  }

  async function seedRichSession(database: string) {
    const repos = createRepositories(database);
    await repos.agents.save({
      id: 'codex',
      name: 'Codex',
      command: 'codex',
      args: [],
      protocol: 'acp',
      version: '0.42.1',
      env: { OPENAI_API_KEY: 'sk-agentenvsecret1234567890' },
      permissionMode: 'full-trust',
      timeout: 600,
      capabilities: { pause: false, resume: true },
      builtin: true
    });
    await repos.config.set('web.access_secret', 'MasterWebSecret999999');
    await repos.config.set('lark.bots', JSON.stringify([
      { appId: 'cli_bot_1', appSecret: 'LarkConfiguredSecret888888' }
    ]));

    const session: Session = {
      id: 'ses_trace_1',
      agentId: 'codex',
      state: 'completed',
      cwd: '/tmp/workspace',
      model: 'gpt-5.3-codex',
      reasoningEffort: 'high',
      protocol: 'acp',
      engine: 'acpx',
      permissionMode: 'full-trust',
      source: 'lark',
      sourceId: 'cli_bot_1:oc_chat_1:group:chat',
      systemPrompt: 'System secret check: Authorization: Bearer sys_secret_12345',
      runId: 'run_trace_1',
      createdAt: '2026-12-01T07:00:00.000Z',
      updatedAt: '2026-12-01T07:10:00.000Z'
    };
    await repos.sessions.save(session);
    await repos.sessions.saveTitles('ses_trace_1', { customTitle: 'Trace Demo Session', updatedAt: '2026-12-01T07:10:00.000Z' });

    const tasks: TaskRecord[] = [
      {
        id: 'task_1',
        sessionId: 'ses_trace_1',
        prompt: 'Turn 1 prompt with https://user:pw1@example.com/a?t=tok_t1',
        sentPrompt: '[injected prefix]\nTurn 1 prompt with https://user:pw1@example.com/a?t=tok_t1',
        finalText: 'Turn 1 done cleanly.',
        status: 'completed',
        createdAt: '2026-12-01T07:01:00.000Z',
        updatedAt: '2026-12-01T07:02:00.000Z'
      },
      {
        id: 'task_2',
        sessionId: 'ses_trace_1',
        prompt: '[图片] https://files.example.com/screen.png?access_token=att_tok_t2\nDebug API failure with ghp_0123456789abcdefghij0123456789',
        sentPrompt: '[图片] https://files.example.com/screen.png?access_token=att_tok_t2\nDebug API failure with ghp_0123456789abcdefghij0123456789',
        status: 'failed',
        createdAt: '2026-12-01T07:03:00.000Z',
        updatedAt: '2026-12-01T07:05:00.000Z'
      },
      {
        id: 'task_3',
        sessionId: 'ses_trace_1',
        prompt: 'Turn 3 interrupted prompt ONLY_IN_TASK_3',
        status: 'interrupted',
        createdAt: '2026-12-01T07:06:00.000Z',
        updatedAt: '2026-12-01T07:07:00.000Z'
      }
    ];
    for (const task of tasks) await repos.tasks.save(task);

    const events: AgentEvent[] = [
      // Turn 1
      { id: 'e1', sessionId: 'ses_trace_1', sequence: 1, type: 'task', timestamp: '2026-12-01T07:01:00.000Z', data: { task: { id: 'task_1', status: 'running' } } },
      { id: 'e2', sessionId: 'ses_trace_1', sequence: 2, type: 'text', timestamp: '2026-12-01T07:01:00.100Z', data: { role: 'user', taskId: 'task_1', text: tasks[0]!.prompt } },
      { id: 'e3', sessionId: 'ses_trace_1', sequence: 3, type: 'thinking', timestamp: '2026-12-01T07:01:01.000Z', data: { text: 'Think part A ' } },
      { id: 'e4', sessionId: 'ses_trace_1', sequence: 4, type: 'thinking', timestamp: '2026-12-01T07:01:01.200Z', data: { text: 'and part B ONLY_IN_TASK_1' } },
      { id: 'e5', sessionId: 'ses_trace_1', sequence: 5, type: 'text', timestamp: '2026-12-01T07:01:05.000Z', data: { role: 'assistant', text: 'Turn 1 ' } },
      { id: 'e6', sessionId: 'ses_trace_1', sequence: 6, type: 'text', timestamp: '2026-12-01T07:01:05.500Z', data: { role: 'assistant', text: 'done cleanly.' } },
      { id: 'e7', sessionId: 'ses_trace_1', sequence: 7, type: 'completed', timestamp: '2026-12-01T07:02:00.000Z', data: { stopReason: 'end_turn' } },
      // Interleaved task_2 queued ping right before Turn 2 anchor
      { id: 'e8', sessionId: 'ses_trace_1', sequence: 8, type: 'task', timestamp: '2026-12-01T07:03:00.000Z', data: { task: { id: 'task_2', status: 'running' } } },
      // Turn 2 (failed with tool call + secret + attachment + interleaved task_3 queued event)
      { id: 'e9', sessionId: 'ses_trace_1', sequence: 9, type: 'text', timestamp: '2026-12-01T07:03:00.100Z', data: { role: 'user', taskId: 'task_2', text: tasks[1]!.prompt, attachments: [{ name: 'diag.log', url: 'https://files.example.com/diag.log?token=att_meta_tok_2', mimeType: 'text/plain', size: 512 }] } },
      {
        id: 'e10', sessionId: 'ses_trace_1', sequence: 10, type: 'tool_call', timestamp: '2026-12-01T07:03:02.000Z',
        data: {
          id: 'tc_2',
          name: 'bash',
          status: 'failed',
          startedAt: '2026-12-01T07:03:02.000Z',
          completedAt: '2026-12-01T07:03:05.000Z',
          input: {
            command: 'curl -H "Authorization: Bearer tool_bearer_secret" https://api.feishu.cn/x?t=tool_qs_tok',
            env: { LARK_APP_SECRET: 'LarkConfiguredSecret888888' }
          },
          output: {
            exitCode: 1,
            stderr: 'HTTP 401 ERR_TOKEN_INVALID Cookie: agentdock_web=leak_cookie_t2'
          }
        }
      },
      // Interleaved queued event for task_3 during task_2: MUST NOT leak into task_2 single-task export!
      { id: 'e11', sessionId: 'ses_trace_1', sequence: 11, type: 'task', timestamp: '2026-12-01T07:03:06.000Z', data: { task: { id: 'task_3', status: 'queued' } } },
      { id: 'e12', sessionId: 'ses_trace_1', sequence: 12, type: 'error', timestamp: '2026-12-01T07:05:00.000Z', data: { code: 'ERR_UPSTREAM_401', message: 'Upstream rejected t-g1049abcdefghijklmno999999 with LarkConfiguredSecret888888' } },
      // Turn 3 (interrupted)
      { id: 'e13', sessionId: 'ses_trace_1', sequence: 13, type: 'text', timestamp: '2026-12-01T07:06:00.000Z', data: { role: 'user', taskId: 'task_3', text: tasks[2]!.prompt } },
      { id: 'e14', sessionId: 'ses_trace_1', sequence: 14, type: 'error', timestamp: '2026-12-01T07:07:00.000Z', data: { message: 'Interrupted ONLY_IN_TASK_3' } }
    ];
    for (const event of events) await repos.events.append(event);

    await repos.usage.save({
      id: 'usage_1',
      sessionId: 'ses_trace_1',
      taskId: 'task_1',
      agentId: 'codex',
      cwd: '/tmp/workspace',
      model: 'gpt-5.3-codex',
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      thoughtTokens: 10,
      totalTokens: 150,
      costUsd: 0.002,
      durationMs: 1200,
      generationMs: 800,
      ttftMs: 120,
      source: 'acp',
      createdAt: '2026-12-01T07:02:00.000Z'
    });
    await repos.usage.save({
      id: 'usage_2',
      sessionId: 'ses_trace_1',
      taskId: 'task_2',
      agentId: 'codex',
      cwd: '/tmp/workspace',
      model: 'gpt-5.3-codex',
      inputTokens: 200,
      outputTokens: 30,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      thoughtTokens: 0,
      totalTokens: 230,
      costUsd: 0.004,
      durationMs: 3100,
      generationMs: 400,
      ttftMs: 210,
      source: 'acp',
      createdAt: '2026-12-01T07:05:00.000Z'
    });

    repos.close();
  }

  it('strictly isolates single-task export without cross-task leakage and redacts all secrets', async () => {
    const { database } = makeTempDb();
    await seedRichSession(database);
    const repos = createRepositories(database);
    try {
      const ds = createReposTraceDataSource(repos, { appVersion: '0.4.99' });
      const { content: jsonText } = await exportTraceToString(ds, {
        sessionId: 'ses_trace_1',
        scope: 'task',
        taskId: 'task_2',
        format: 'json',
        lang: 'zh',
        now: () => FIXED_NOW
      });

      const doc = JSON.parse(jsonText);
      expect(doc.schemaVersion).toBe(TRACE_EXPORT_SCHEMA_VERSION);
      expect(doc.format).toBe(TRACE_EXPORT_FORMAT_ID);
      expect(doc.export).toMatchObject({
        scope: 'task',
        taskId: 'task_2',
        lang: 'zh',
        exportedAt: FIXED_NOW,
        inProgress: false,
        redacted: true,
        agentDockVersion: '0.4.99'
      });
      expect(doc.export.cutoffAt).toBeUndefined();

      // Strictly isolated to task_2 only
      expect(doc.tasks).toHaveLength(1);
      expect(doc.tasks[0].id).toBe('task_2');
      expect(doc.tasks[0].index).toBe(2);
      expect(doc.tasks[0].status).toBe('failed');
      expect(doc.tasks[0].statusLabel).toBe('失败');
      expect(doc.usage.turns).toHaveLength(1);
      expect(doc.usage.turns[0].taskId).toBe('task_2');

      // No events or text from task_1 or task_3
      expect(jsonText).not.toContain('ONLY_IN_TASK_1');
      expect(jsonText).not.toContain('ONLY_IN_TASK_3');
      expect(jsonText).not.toContain('Turn 1 done cleanly');
      expect(doc.events.some((e: { type: string; data?: { task?: { id?: string } } }) => e.type === 'task' && e.data?.task?.id === 'task_3')).toBe(false);

      // Zero secret leakage
      for (const secret of [
        'sys_secret_12345',
        'att_tok_t2',
        'att_meta_tok_2',
        'ghp_0123456789abcdefghij0123456789',
        'tool_bearer_secret',
        'tool_qs_tok',
        'LarkConfiguredSecret888888',
        'leak_cookie_t2',
        't-g1049abcdefghijklmno999999'
      ]) {
        expect(jsonText, `secret leaked in task export: ${secret}`).not.toContain(secret);
      }

      // Error code and diagnostic details preserved verbatim
      expect(doc.summary.errorCount).toBe(1);
      expect(doc.summary.failedToolCallCount).toBe(1);
      expect(doc.summary.errors[0].code).toBe('ERR_UPSTREAM_401');
      expect(doc.session.agentVersion).toBe('0.42.1');
      expect(doc.events[0].attachments.length).toBeGreaterThanOrEqual(2);
    } finally {
      repos.close();
    }
  });

  it('covers all paginated events in full-session export and coalesces streaming chunks', async () => {
    const { database } = makeTempDb();
    const repos = createRepositories(database);
    const session: Session = {
      id: 'ses_large',
      agentId: 'codex',
      state: 'thinking',
      cwd: '/tmp/large',
      runId: 'run_large',
      createdAt: '2026-12-01T07:00:00.000Z',
      updatedAt: '2026-12-01T07:01:00.000Z'
    };
    await repos.sessions.save(session);
    await repos.tasks.save({
      id: 'task_run',
      sessionId: 'ses_large',
      prompt: 'Run long task',
      status: 'running',
      createdAt: '2026-12-01T07:00:01.000Z',
      updatedAt: '2026-12-01T07:01:00.000Z'
    });
    await repos.events.append({
      id: 'ev_anchor',
      sessionId: 'ses_large',
      sequence: 1,
      type: 'text',
      timestamp: '2026-12-01T07:00:01.000Z',
      data: { role: 'user', taskId: 'task_run', text: 'Run long task' }
    });
    // Insert 450 streaming events (> RECORD_EVENT_LIMIT=200 and multiple pages when pageSize=40)
    for (let i = 2; i <= 451; i++) {
      await repos.events.append({
        id: `ev_${i}`,
        sessionId: 'ses_large',
        sequence: i,
        type: i <= 251 ? 'thinking' : 'text',
        timestamp: `2026-12-01T07:00:${String(Math.floor(i / 10)).padStart(2, '0')}.000Z`,
        data: i <= 251 ? { text: `t${i} ` } : { role: 'assistant', text: `a${i} ` }
      });
    }
    try {
      const ds = createReposTraceDataSource(repos);
      const { content: jsonText } = await exportTraceToString(ds, {
        sessionId: 'ses_large',
        scope: 'session',
        format: 'json',
        lang: 'en',
        pageSize: 40,
        now: () => FIXED_NOW
      });
      const doc = JSON.parse(jsonText);
      // All 451 persisted rows covered across 12 pages
      expect(doc.summary.rawEventCount).toBe(451);
      // Coalesced into 3 timeline entries: 1 user anchor + 1 merged thinking + 1 merged assistant text
      expect(doc.summary.exportedEventCount).toBe(3);
      expect(doc.events[1]).toMatchObject({ type: 'thinking', sequence: 2, endSequence: 251, mergedCount: 250 });
      expect(doc.events[2]).toMatchObject({ type: 'text', sequence: 252, endSequence: 451, mergedCount: 200 });
      expect(doc.events[2].data.text).toContain('a252 ');
      expect(doc.events[2].data.text).toContain('a451 ');

      // In-progress cutoff timestamp recorded & uncollected metadata NOT fabricated
      expect(doc.export.inProgress).toBe(true);
      expect(doc.export.cutoffAt).toBe(FIXED_NOW);
      expect(doc.export.cutoffNote).toContain(FIXED_NOW);
      expect(doc.usage).toBeUndefined();
      expect(doc.session.model).toBeUndefined();
      expect(doc.session.agentVersion).toBeUndefined();

      // Markdown in English includes cutoff banner & localized headings
      const { content: mdText } = await exportTraceToString(ds, {
        sessionId: 'ses_large',
        scope: 'session',
        format: 'md',
        lang: 'en',
        pageSize: 40,
        now: () => FIXED_NOW
      });
      expect(mdText).toContain('# AgentDock Execution Trace (Full Session)');
      expect(mdText).toContain('Export Cutoff (In-Progress Snapshot)');
      expect(mdText).toContain(FIXED_NOW);
      expect(mdText).toContain('a451');
    } finally {
      repos.close();
    }
  });

  it('handles unanchored tasks (failed before anchor) cleanly without leaking other tasks', async () => {
    const { database } = makeTempDb();
    const repos = createRepositories(database);
    await repos.sessions.save({
      id: 'ses_unanchored',
      agentId: 'codex',
      state: 'idle',
      cwd: '/tmp/unanchored',
      runId: 'run_u',
      createdAt: '2026-12-01T07:00:00.000Z',
      updatedAt: '2026-12-01T07:02:00.000Z'
    });
    await repos.tasks.save({
      id: 'task_ok',
      sessionId: 'ses_unanchored',
      prompt: 'Healthy turn SECRET_TURN_1',
      status: 'completed',
      createdAt: '2026-12-01T07:00:01.000Z',
      updatedAt: '2026-12-01T07:00:10.000Z'
    });
    await repos.tasks.save({
      id: 'task_reconnect_fail',
      sessionId: 'ses_unanchored',
      prompt: 'Turn that failed to connect',
      status: 'failed',
      createdAt: '2026-12-01T07:01:00.000Z',
      updatedAt: '2026-12-01T07:01:02.000Z'
    });
    await repos.events.append({ id: 'u1', sessionId: 'ses_unanchored', sequence: 1, type: 'text', timestamp: '2026-12-01T07:00:01.000Z', data: { role: 'user', taskId: 'task_ok', text: 'Healthy turn SECRET_TURN_1' } });
    await repos.events.append({ id: 'u2', sessionId: 'ses_unanchored', sequence: 2, type: 'text', timestamp: '2026-12-01T07:00:05.000Z', data: { role: 'assistant', text: 'Answer from turn 1' } });
    await repos.events.append({ id: 'u3', sessionId: 'ses_unanchored', sequence: 3, type: 'error', timestamp: '2026-12-01T07:01:02.000Z', data: { taskId: 'task_reconnect_fail', code: 'ECONNREFUSED', message: '连接 Agent 失败：ECONNREFUSED Authorization: Bearer oops12345' } });
    try {
      const ds = createReposTraceDataSource(repos);
      const { content } = await exportTraceToString(ds, {
        sessionId: 'ses_unanchored',
        scope: 'task',
        taskId: 'task_reconnect_fail',
        format: 'json',
        lang: 'zh',
        now: () => FIXED_NOW
      });
      const doc = JSON.parse(content);
      expect(doc.tasks).toHaveLength(1);
      expect(doc.tasks[0].id).toBe('task_reconnect_fail');
      expect(doc.events).toHaveLength(1);
      expect(doc.events[0].type).toBe('error');
      expect(doc.summary.errors[0].code).toBe('ECONNREFUSED');
      expect(content).not.toContain('SECRET_TURN_1');
      expect(content).not.toContain('Answer from turn 1');
      expect(content).not.toContain('oops12345');
    } finally {
      repos.close();
    }
  });

  it('produces consistent exports across Web HTTP API (including session-scoped auth) and CLI (-o and stdout)', async () => {
    const { dir, database } = makeTempDb();
    await seedRichSession(database);

    const repos = createRepositories(database);
    const runtime = new AgentDockRuntime(repos);
    const webSecret = 'test_web_auth_secret_for_trace_export';
    const app = await buildApp(runtime, {
      config: repos.config,
      webAuth: { enabled: true, secret: webSecret }
    });

    try {
      // 1. Session-scoped token is allowed to export its own session trace (and denied other sessions)
      const sessionToken = issueSessionToken('ses_trace_1', webSecret);
      const cookie = `agentdock_web_session=${encodeURIComponent(sessionToken)}`;

      const forbiddenRes = await app.inject({
        method: 'GET',
        url: '/api/sessions/ses_other/trace/export?format=json',
        remoteAddress: '10.0.0.5',
        headers: { host: 'dock.lan:4310', cookie }
      });
      expect(forbiddenRes.statusCode).toBe(403);

      // 2. Web HTTP API JSON export (full session)
      const webJsonRes = await app.inject({
        method: 'GET',
        url: '/api/sessions/ses_trace_1/trace/export?scope=session&format=json&lang=zh',
        remoteAddress: '10.0.0.5',
        headers: { host: 'dock.lan:4310', cookie }
      });
      expect(webJsonRes.statusCode).toBe(200);
      expect(webJsonRes.headers['content-type']).toContain('application/json');
      expect(webJsonRes.headers['content-disposition']).toMatch(/^attachment; filename="agent-dock-trace-ses_trace_1-.*\.json"$/);
      expect(webJsonRes.headers['x-content-type-options']).toBe('nosniff');
      expect(webJsonRes.headers['cache-control']).toBe('no-store');
      expect(webJsonRes.headers['x-agentdock-trace-schema']).toBe(TRACE_EXPORT_SCHEMA_VERSION);

      // 3. CLI JSON export (stdout)
      const cliJsonText = await runSessionExport('ses_trace_1', {
        database,
        format: 'json',
        lang: 'zh'
      });

      const webDoc = JSON.parse(webJsonRes.body);
      const cliDoc = JSON.parse(cliJsonText);
      // Normalize exportedAt timestamp before asserting exact structural parity
      expect({ ...webDoc, export: { ...webDoc.export, exportedAt: 'X' } })
        .toEqual({ ...cliDoc, export: { ...cliDoc.export, exportedAt: 'X' } });

      // 4. Web HTTP API + CLI single-task Markdown export with -o output file
      const outPath = join(dir, 'nested', 'task2-trace.md');
      const notice = await streamSessionExport('ses_trace_1', {
        database,
        task: 'task_2',
        format: 'md',
        lang: 'en',
        output: outPath,
        now: () => FIXED_NOW
      });
      expect(notice).toContain(outPath);
      const fileContent = readFileSync(outPath, 'utf8');
      expect(fileContent).toContain('# AgentDock Execution Trace (Single Task)');
      expect(fileContent).toContain('`task_2`');
      expect(fileContent).toContain('ERR_UPSTREAM_401');
      expect(fileContent).not.toContain('ONLY_IN_TASK_1');
      expect(fileContent).not.toContain('LarkConfiguredSecret888888');
      expect(fileContent).not.toContain('ghp_0123456789abcdefghij0123456789');

      // 5. Validation error responses
      const badFormat = await app.inject({
        method: 'GET',
        url: '/api/sessions/ses_trace_1/trace/export?format=xml',
        headers: { cookie }
      });
      expect(badFormat.statusCode).toBe(400);
      expect(JSON.parse(badFormat.body).error.code).toBe('INVALID_EXPORT_FORMAT');

      const missingTask = await app.inject({
        method: 'GET',
        url: '/api/sessions/ses_trace_1/trace/export?scope=task',
        headers: { cookie }
      });
      expect(missingTask.statusCode).toBe(400);
      expect(JSON.parse(missingTask.body).error.code).toBe('TASK_ID_REQUIRED');

      const unknownTask = await app.inject({
        method: 'GET',
        url: '/api/sessions/ses_trace_1/trace/export?scope=task&taskId=task_missing',
        headers: { cookie }
      });
      expect(unknownTask.statusCode).toBe(404);
      expect(JSON.parse(unknownTask.body).error.code).toBe('TASK_NOT_FOUND');

      // 6. Configurable redaction via Web HTTP API & CLI: raw unredacted export & per-rule custom redaction
      expect(webJsonRes.headers['x-agentdock-trace-redacted']).toBe('true');
      expect(webDoc.export.redacted).toBe(true);
      expect(webDoc.export.redactionPolicy).toBe('default-strict');
      expect(webDoc.export.redactionRules).toEqual(['tokens', 'headers', 'urls', 'fields']);

      // 6a. redact=false (RAW) preserves plaintext credentials & marks RAW clearly in header, metadata & filename
      const rawJsonRes = await app.inject({
        method: 'GET',
        url: '/api/sessions/ses_trace_1/trace/export?format=json&lang=zh&redact=false',
        headers: { cookie }
      });
      expect(rawJsonRes.statusCode).toBe(200);
      expect(rawJsonRes.headers['x-agentdock-trace-redacted']).toBe('false');
      expect(rawJsonRes.headers['content-disposition']).toMatch(/^attachment; filename="agent-dock-trace-ses_trace_1-raw-.*\.json"$/);
      const rawDoc = JSON.parse(rawJsonRes.body);
      expect(rawDoc.export.redacted).toBe(false);
      expect(rawDoc.export.redactionPolicy).toBe('none');
      expect(rawDoc.export.redactionRules).toEqual([]);
      expect(rawDoc.summary.redactionCount).toBe(0);
      expect(rawJsonRes.body).toContain('sys_secret_12345');
      expect(rawJsonRes.body).toContain('LarkConfiguredSecret888888');
      expect(rawJsonRes.body).toContain('ghp_0123456789abcdefghij0123456789');

      const rawMdRes = await app.inject({
        method: 'GET',
        url: '/api/sessions/ses_trace_1/trace/export?format=md&lang=zh&redact=false',
        headers: { cookie }
      });
      expect(rawMdRes.statusCode).toBe(200);
      expect(rawMdRes.body).toContain('未脱敏（RAW）');
      expect(rawMdRes.body).toContain('`unredacted`（未脱敏 · RAW）');
      expect(rawMdRes.body).toContain('0（未启用脱敏 · RAW）');
      expect(rawMdRes.body).toContain('sys_secret_12345');

      // 6b. Custom subset: redactRules=tokens,urls redacts tokens & credentialed URLs while keeping configured secret fields & non-Bearer headers
      const customMdRes = await app.inject({
        method: 'GET',
        url: '/api/sessions/ses_trace_1/trace/export?format=md&lang=en&redactRules=tokens,urls',
        headers: { cookie }
      });
      expect(customMdRes.statusCode).toBe(200);
      expect(customMdRes.headers['x-agentdock-trace-redacted']).toBe('true');
      expect(customMdRes.body).toContain('Custom redaction active (rules: Access Tokens & API Keys, Credentialed URLs & Private Keys)');
      expect(customMdRes.body).toContain('`redacted` (Custom: Access Tokens & API Keys, Credentialed URLs & Private Keys)');
      expect(customMdRes.body).not.toContain('ghp_0123456789abcdefghij0123456789');
      expect(customMdRes.body).not.toContain('pw1');
      // Configured literal secret belongs to `fields` rule, so it remains intact when `fields` is unchecked
      expect(customMdRes.body).toContain('LarkConfiguredSecret888888');

      // 6c. CLI --no-redact & --redact-rules
      const rawOutPath = join(dir, 'raw-trace.md');
      const rawNotice = await streamSessionExport('ses_trace_1', {
        database,
        format: 'md',
        lang: 'zh',
        redact: false,
        output: rawOutPath,
        now: () => FIXED_NOW
      });
      expect(rawNotice).toContain('未脱敏（RAW）');
      const rawFileContent = readFileSync(rawOutPath, 'utf8');
      expect(rawFileContent).toContain('LarkConfiguredSecret888888');
      expect(rawFileContent).toContain('未脱敏（RAW）');

      const cliCustomJson = await runSessionExport('ses_trace_1', {
        database,
        format: 'json',
        lang: 'en',
        redactRules: 'tokens,urls',
        now: () => FIXED_NOW
      });
      const cliCustomDoc = JSON.parse(cliCustomJson);
      expect(cliCustomDoc.export).toMatchObject({
        redacted: true,
        redactionPolicy: 'custom',
        redactionRules: ['tokens', 'urls']
      });
      expect(cliCustomDoc.summary.redactionCount).toBeGreaterThan(0);
      expect(cliCustomDoc.summary.redactionCountsByRule?.fields).toBeUndefined();

      // 6d. Invalid redact / redactRules query params rejected with 400
      const badRedact = await app.inject({
        method: 'GET',
        url: '/api/sessions/ses_trace_1/trace/export?redact=maybe',
        headers: { cookie }
      });
      expect(badRedact.statusCode).toBe(400);
      expect(JSON.parse(badRedact.body).error.code).toBe('INVALID_EXPORT_REDACT');

      const badRules = await app.inject({
        method: 'GET',
        url: '/api/sessions/ses_trace_1/trace/export?redactRules=tokens,unknown_rule',
        headers: { cookie }
      });
      expect(badRules.statusCode).toBe(400);
      expect(JSON.parse(badRules.body).error.code).toBe('INVALID_REDACT_RULES');
    } finally {
      await app.close();
      repos.close();
    }
  });
});

describe('granular redaction rule isolation', () => {
  it('enforces each rule category independently and supports disabled pass-through mode', () => {
    const sample = {
      tokenLine: 'Token sk-proj-1234567890abcdefghijklmnop and ghp_1234567890abcdefghijklmnop123456',
      headerLine: 'Cookie: agentdock_web=cookie_val_999',
      urlLine: 'https://alice:pw_secret@git.internal/repo?access_token=qs_tok_888',
      fieldLine: 'LARK_APP_SECRET=field_sec_777',
      bareSecret: 'ConfiguredBareSecret12345',
      headers: {
        Cookie: 'sid=obj_cookie_111',
        'Content-Type': 'application/json'
      },
      env: {
        APP_SECRET: 'obj_env_secret_222',
        NODE_ENV: 'production'
      }
    };

    const raw = createTraceRedactor(['ConfiguredBareSecret12345'], { enabled: false });
    expect(raw.enabled).toBe(false);
    expect(raw.activeRules).toEqual([]);
    expect(raw.redactValue(sample)).toEqual(sample);
    expect(raw.count).toBe(0);

    const tokensOnly = createTraceRedactor(['ConfiguredBareSecret12345'], { rules: ['tokens'] });
    const tOut = tokensOnly.redactValue(sample);
    expect(tOut.tokenLine).not.toContain('sk-proj-1234567890abcdefghijklmnop');
    expect(tOut.tokenLine).not.toContain('ghp_1234567890abcdefghijklmnop123456');
    expect(tOut.headerLine).toContain('cookie_val_999');
    expect(tOut.urlLine).toContain('pw_secret');
    expect(tOut.fieldLine).toContain('field_sec_777');
    expect(tOut.bareSecret).toBe('ConfiguredBareSecret12345');
    expect(tokensOnly.countsByRule.tokens).toBe(2);
    expect(tokensOnly.countsByRule.headers).toBeUndefined();

    const headersOnly = createTraceRedactor(['ConfiguredBareSecret12345'], { rules: ['headers'] });
    const hOut = headersOnly.redactValue(sample);
    expect(hOut.headerLine).not.toContain('cookie_val_999');
    expect(hOut.headers.Cookie).toBe(REDACTED_VALUE);
    expect(hOut.headers['Content-Type']).toBe('application/json');
    expect(hOut.env.APP_SECRET).toBe('obj_env_secret_222');
    expect(hOut.tokenLine).toContain('sk-proj-1234567890abcdefghijklmnop');
    expect(headersOnly.countsByRule.headers).toBeGreaterThanOrEqual(2);

    const urlsOnly = createTraceRedactor(['ConfiguredBareSecret12345'], { rules: ['urls'] });
    const uOut = urlsOnly.redactValue(sample);
    expect(uOut.urlLine).not.toContain('pw_secret');
    expect(uOut.urlLine).not.toContain('qs_tok_888');
    expect(uOut.headerLine).toContain('cookie_val_999');
    expect(uOut.fieldLine).toContain('field_sec_777');
    expect(urlsOnly.countsByRule.urls).toBe(2);

    const fieldsOnly = createTraceRedactor(['ConfiguredBareSecret12345'], { rules: ['fields'] });
    const fOut = fieldsOnly.redactValue(sample);
    expect(fOut.fieldLine).not.toContain('field_sec_777');
    expect(fOut.bareSecret).toBe(REDACTED_VALUE);
    expect(fOut.env.APP_SECRET).toBe(REDACTED_VALUE);
    expect(fOut.env.NODE_ENV).toBe('production');
    expect(fOut.headers.Cookie).toBe('sid=obj_cookie_111');
    expect(fOut.tokenLine).toContain('sk-proj-1234567890abcdefghijklmnop');
    expect(fieldsOnly.countsByRule.fields).toBeGreaterThanOrEqual(3);
  });

  it('renders status-only and legacy unmanaged_background notices as deduplicated System Notice sections in Markdown trace export (#203)', async () => {
    const repos = createRepositories(':memory:');
    try {
      await repos.sessions.save({
        id: 'ses_sys_notice',
        agentId: 'codex',
        state: 'completed',
        cwd: '/tmp/workspace',
        model: 'gpt-5.3-codex',
        runId: 'run_sys_1',
        createdAt: '2026-12-26T10:00:00.000Z',
        updatedAt: '2026-12-26T10:02:00.000Z'
      });
      await repos.tasks.save({
        id: 'task_sys_1',
        sessionId: 'ses_sys_notice',
        prompt: '跑评估（新版 status-only）',
        finalText: '已在后台启动 eval.py。',
        status: 'completed',
        createdAt: '2026-12-26T10:00:00.000Z',
        updatedAt: '2026-12-26T10:00:30.000Z'
      });
      await repos.tasks.save({
        id: 'task_sys_2',
        sessionId: 'ses_sys_notice',
        prompt: '跑评估（旧版双发去重）',
        finalText: '已启动旧版任务。',
        status: 'completed',
        createdAt: '2026-12-26T10:01:00.000Z',
        updatedAt: '2026-12-26T10:01:30.000Z'
      });
      await repos.tasks.save({
        id: 'task_sys_3',
        sessionId: 'ses_sys_notice',
        prompt: '跑评估（仅旧版文本）',
        finalText: '已启动纯文本旧版任务。',
        status: 'completed',
        createdAt: '2026-12-26T10:02:00.000Z',
        updatedAt: '2026-12-26T10:02:30.000Z'
      });

      // Turn 1: status-only (post-#203)
      await repos.events.append({ id: 'es1', sessionId: 'ses_sys_notice', sequence: 1, type: 'text', timestamp: '2026-12-26T10:00:00.000Z', data: { role: 'user', taskId: 'task_sys_1', text: '跑评估（新版 status-only）' } });
      await repos.events.append({ id: 'es2', sessionId: 'ses_sys_notice', sequence: 2, type: 'text', timestamp: '2026-12-26T10:00:05.000Z', data: { role: 'assistant', text: '已在后台启动 eval.py。' } });
      await repos.events.append({
        id: 'es3',
        sessionId: 'ses_sys_notice',
        sequence: 3,
        type: 'status',
        timestamp: '2026-12-26T10:00:06.000Z',
        data: {
          state: 'acpx_sync_guard',
          phase: 'unmanaged_background_notice',
          reason: 'unmanaged_background_tool',
          tools: [{ id: 'tc1', name: 'run_command', kind: 'daemon_command', command: 'python3 runner.py --cycles 20' }],
          message: '**⚠ AgentDock 系统提醒**（仅展示，不进入模型上下文）：检测到未由 AgentDock 托管的后台进程（`IsDaemon=true`：`python3 runner.py --cycles 20`）。'
        }
      });

      // Turn 2: legacy dual-emit (status + systemNotice text) -> deduplicated in Markdown
      await repos.events.append({ id: 'es4', sessionId: 'ses_sys_notice', sequence: 4, type: 'text', timestamp: '2026-12-26T10:01:00.000Z', data: { role: 'user', taskId: 'task_sys_2', text: '跑评估（旧版双发去重）' } });
      await repos.events.append({ id: 'es5', sessionId: 'ses_sys_notice', sequence: 5, type: 'text', timestamp: '2026-12-26T10:01:05.000Z', data: { role: 'assistant', text: '已启动旧版任务。' } });
      await repos.events.append({
        id: 'es6',
        sessionId: 'ses_sys_notice',
        sequence: 6,
        type: 'status',
        timestamp: '2026-12-26T10:01:06.000Z',
        data: { state: 'acpx_sync_guard', phase: 'unmanaged_background_notice', reason: 'deferred_async_wait', message: '> **⚠ AgentDock 后台任务提醒**：旧版提醒' }
      });
      await repos.events.append({ id: 'es7', sessionId: 'ses_sys_notice', sequence: 7, type: 'text', timestamp: '2026-12-26T10:01:07.000Z', data: { role: 'assistant', text: '\n\n> **⚠ AgentDock 后台任务提醒**：旧版提醒', systemNotice: 'unmanaged_background' } });

      // Turn 3: standalone legacy text event without preceding status
      await repos.events.append({ id: 'es8', sessionId: 'ses_sys_notice', sequence: 8, type: 'text', timestamp: '2026-12-26T10:02:00.000Z', data: { role: 'user', taskId: 'task_sys_3', text: '跑评估（仅旧版文本）' } });
      await repos.events.append({ id: 'es9', sessionId: 'ses_sys_notice', sequence: 9, type: 'text', timestamp: '2026-12-26T10:02:05.000Z', data: { role: 'assistant', text: '已启动纯文本旧版任务。' } });
      await repos.events.append({ id: 'es10', sessionId: 'ses_sys_notice', sequence: 10, type: 'text', timestamp: '2026-12-26T10:02:06.000Z', data: { role: 'assistant', text: '> **⚠ AgentDock 后台任务提醒**：纯文本旧版提醒', systemNotice: 'unmanaged_background' } });

      const ds = createReposTraceDataSource(repos, { appVersion: '0.4.50' });
      const { content: enMd } = await exportTraceToString(ds, {
        sessionId: 'ses_sys_notice',
        scope: 'session',
        format: 'md',
        lang: 'en',
        now: () => FIXED_NOW
      });
      expect(enMd).toContain('#2 · Assistant Output');
      expect(enMd).toContain('#3 · System Notice (`unmanaged_background`) (`status`)');
      expect(enMd).toContain('AgentDock System Notice');
      expect(enMd).toContain('python3 runner.py --cycles 20');
      expect(enMd).toContain('#6 · System Notice (`unmanaged_background`) (`status`)');
      expect(enMd).not.toContain('#7 · ');
      expect(enMd).toContain('#10 · System Notice (`unmanaged_background`)');
      expect(enMd).not.toContain('#10 · Assistant');

      const { content: zhMd } = await exportTraceToString(ds, {
        sessionId: 'ses_sys_notice',
        scope: 'session',
        format: 'md',
        lang: 'zh',
        now: () => FIXED_NOW
      });
      expect(zhMd).toContain('#3 · 系统提醒（`unmanaged_background`） (`status`)');
      expect(zhMd).toContain('AgentDock 系统提醒');
      expect(zhMd).not.toContain('#7 · ');
      expect(zhMd).toContain('#10 · 系统提醒（`unmanaged_background`）');
    } finally {
      repos.close();
    }
  });
});
