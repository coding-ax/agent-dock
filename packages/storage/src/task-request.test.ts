import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { LarkAvatarTurnDelivery } from '@agent-dock/agent-dock-shared';
import { createRepositories } from './index.js';

describe('task request storage', () => {
  it('migrates an existing database and persists the actual Agent request', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'agentdock-task-request-'));
    try {
      const filename = join(directory, 'agentdock.db');
      const old = new Database(filename);
      old.exec('CREATE TABLE tasks (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, prompt TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)');
      old.close();
      const repos = createRepositories(filename);
      try {
        const task = { id: 'task_1', sessionId: 'ses_1', prompt: '用户原文', sentPrompt: '[预注入]\n用户原文', finalText: '本轮最终输出', status: 'completed', createdAt: '', updatedAt: '' };
        const avatarDelivery: LarkAvatarTurnDelivery = {
          kind: 'review', context: { channel: 'lark-avatar', source: {
            accountRef: 'account_fixture', chatId: 'oc_fixture', chatType: 'group', messageId: 'om_fixture',
            threadKey: 'lark:oc_fixture', forwardMode: 'final_only', replyTarget: { rootId: 'om_fixture', quote: true }
          } }
        };
        await repos.tasks.save(task);
        await repos.tasks.save({ ...task, id: 'task_avatar', avatarDelivery });
        expect((await repos.tasks.listBySession('ses_1')).find(row => row.id === task.id)).toMatchObject({ ...task, avatarDelivery: null });
      } finally {
        repos.close();
      }
      const reopened = createRepositories(filename);
      try {
        expect((await reopened.tasks.listBySession('ses_1')).find(row => row.id === 'task_avatar')).toMatchObject({
          avatarDelivery: { kind: 'review', context: { source: { chatId: 'oc_fixture', replyTarget: { rootId: 'om_fixture', quote: true } } } }
        });
        const raw = new Database(filename);
        try {
          // 瞬态缺失 chatType（空字符串）不应把合法来源降级为 source: null，归一化为 'unknown'
          raw.prepare('UPDATE tasks SET avatar_delivery = ? WHERE id = ?').run(JSON.stringify({
            kind: 'review',
            context: {
              channel: 'lark-avatar',
              source: {
                accountRef: 'account_fixture', chatId: 'oc_fixture', chatType: '', messageId: 'om_fixture',
                threadKey: 'lark:oc_fixture', forwardMode: 'final_only', replyTarget: {}
              }
            }
          }), 'task_avatar');
          expect((await reopened.tasks.listBySession('ses_1')).find(row => row.id === 'task_avatar')?.avatarDelivery).toEqual({
            kind: 'review',
            context: {
              channel: 'lark-avatar',
              source: {
                accountRef: 'account_fixture', chatId: 'oc_fixture', chatType: 'unknown', messageId: 'om_fixture',
                threadKey: 'lark:oc_fixture', forwardMode: 'final_only', replyTarget: {}
              }
            }
          });
          // 非字符串 chatType 仍视为损坏来源，降级为 source: null
          raw.prepare('UPDATE tasks SET avatar_delivery = ? WHERE id = ?').run(JSON.stringify({
            kind: 'review',
            context: {
              channel: 'lark-avatar',
              source: {
                accountRef: 'account_fixture', chatId: 'oc_fixture', chatType: 123, messageId: 'om_fixture',
                threadKey: 'lark:oc_fixture', forwardMode: 'final_only', replyTarget: {}
              }
            }
          }), 'task_avatar');
          expect((await reopened.tasks.listBySession('ses_1')).find(row => row.id === 'task_avatar')?.avatarDelivery).toEqual({
            kind: 'review',
            context: { channel: 'lark-avatar', source: null }
          });
          raw.prepare('UPDATE tasks SET avatar_delivery = ? WHERE id = ?').run('{invalid json', 'task_avatar');
          expect((await reopened.tasks.listBySession('ses_1')).find(row => row.id === 'task_avatar')?.avatarDelivery).toEqual({ kind: 'invalid' });
        } finally {
          raw.close();
        }
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
