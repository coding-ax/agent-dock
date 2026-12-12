/**
 * 稳定本地流程：会话分享令牌关闭阅读模式、拦 /papers、任务 sentPrompt 脱敏。
 * 不碰正式 daemon；临时 HOME，避免扫真实 ~/.agentdock/uploads。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from './app.js';
import { redactEventForShare, redactTaskForShare } from './share-view.js';

vi.mock('node:os', async importOriginal => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: vi.fn(() => actual.homedir()) };
});

import { homedir } from 'node:os';

const apps: Array<{ close(): Promise<void> }> = [];
const tempDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map(app => app.close()));
  const osActual = await vi.importActual<typeof import('node:os')>('node:os');
  vi.mocked(homedir).mockImplementation(() => osActual.homedir());
  await Promise.all(tempDirectories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

describe('share paper reading gate e2e', () => {
  it('blocks paper APIs for session tokens and redacts host paths in task payloads', async () => {
    const home = await mkdtemp(join(tmpdir(), 'agentdock-share-paper-e2e-'));
    tempDirectories.push(home);
    vi.mocked(homedir).mockReturnValue(home);

    const secret = 'e2e-share-paper-secret-0123456789ab';
    const remote = { remoteAddress: '192.168.1.9', headers: { host: '192.168.1.9:4310' } };
    const runtime = {
      listAgents: vi.fn(async () => []),
      listSessions: vi.fn(async () => []),
      getSession: vi.fn(async (id: string) => (id === 'ses_share' ? { id: 'ses_share', cwd: home, agentId: 'codex' } : undefined)),
      getEventPage: vi.fn(async () => []),
      maxEventSequence: vi.fn(async () => 0),
      countEvents: vi.fn(async () => 1),
      getTasks: vi.fn(async () => [{
        id: 'task_1',
        prompt: '请解释这段',
        sentPrompt: '请解释这段\n[文件] D:\\secret\\papers\\private.pdf\n[AgentDock 阅读模式引用规范]\nkeep'
      }]),
      getRecentEvents: vi.fn(async () => [{
        sequence: 1,
        type: 'task',
        data: {
          task: {
            id: 'task_1',
            prompt: '请解释这段',
            sentPrompt: '请解释这段\n[文件] D:\\secret\\papers\\private.pdf\nkeep'
          }
        }
      }])
    };

    const app = await buildApp(runtime as any, { webAuth: { enabled: true, secret }, lark: { env: {} } });
    apps.push(app);

    const { issueSessionToken, issueMasterToken } = await import('./web-access.js');
    const sessionToken = issueSessionToken('ses_share', secret);
    const masterToken = issueMasterToken(secret);

    const capsSession = await app.inject({ method: 'GET', url: `/api/system/capabilities?t=${sessionToken}`, ...remote });
    expect(capsSession.statusCode).toBe(200);
    expect(capsSession.json()).toMatchObject({ accessKind: 'session', paperReading: false });

    const capsMaster = await app.inject({ method: 'GET', url: `/api/system/capabilities?t=${masterToken}`, ...remote });
    expect(capsMaster.statusCode).toBe(200);
    expect(capsMaster.json()).toMatchObject({ accessKind: 'master', paperReading: true });

    expect((await app.inject({ method: 'GET', url: `/api/sessions/ses_share/papers?t=${sessionToken}`, ...remote })).statusCode).toBe(403);
    expect((await app.inject({
      method: 'POST',
      url: `/api/sessions/ses_share/papers/open?t=${sessionToken}`,
      payload: { path: join(home, 'a.pdf') },
      ...remote
    })).statusCode).toBe(403);

    const tasks = await app.inject({ method: 'GET', url: `/api/sessions/ses_share/tasks?t=${sessionToken}`, ...remote });
    expect(tasks.statusCode).toBe(200);
    const sentPrompt = tasks.json()[0]?.sentPrompt as string;
    expect(sentPrompt).toContain('[文件] [redacted]');
    expect(sentPrompt).not.toContain('D:\\secret');

    const record = await app.inject({ method: 'GET', url: `/api/sessions/ses_share/record?t=${sessionToken}`, ...remote });
    expect(record.statusCode).toBe(200);
    const recordSent = record.json().tasks?.[0]?.sentPrompt as string;
    expect(recordSent).toContain('[文件] [redacted]');
    expect(recordSent).not.toContain('private.pdf');

    expect(redactTaskForShare({
      prompt: 'x',
      sentPrompt: 'x\n[文件] /Users/me/private.pdf\ny'
    }).sentPrompt).toBe('x\n[文件] [redacted]\ny');
    expect(redactEventForShare({
      sequence: 1,
      data: { detail: 'see\n[文件] C:\\Users\\me\\a.pdf' }
    }).data).toMatchObject({ detail: 'see\n[文件] [redacted]' });
  });
});
