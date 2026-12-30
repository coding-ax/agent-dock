import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createRepositories } from './index.js';

const openRepos: Array<ReturnType<typeof createRepositories>> = [];
const tempDirs: string[] = [];

afterEach(() => {
  for (const repo of openRepos.splice(0)) {
    repo.close();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createTempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agentdock-member-stats-'));
  tempDirs.push(dir);
  return join(dir, 'state.db');
}

describe('chat_member_stats SQLite repository', () => {
  it('migrates idempotently across restarts and preserves accumulated member statistics', async () => {
    const dbPath = createTempDbPath();

    const first = createRepositories(dbPath);
    const r1 = await first.chatMemberStats.recordInteraction({
      channel: 'lark',
      chatId: 'oc_group_1',
      senderId: 'ou_alice',
      senderName: 'Alice',
      eventKind: 'turn',
      eventId: 'om_msg_1',
      alsoCountMessage: true,
      occurredAt: '2026-12-01T08:00:00.000Z'
    });
    expect(r1.recorded).toBe(true);
    expect(r1.deduplicated).toBe(false);
    expect(r1.record).toMatchObject({
      chatId: 'oc_group_1',
      senderId: 'ou_alice',
      senderName: 'Alice',
      messageCount: 1,
      interactionCount: 1,
      cardActionCount: 0,
      activeDays: 1
    });
    first.close();

    // Re-opening the same SQLite database re-runs CREATE TABLE IF NOT EXISTS cleanly without data loss.
    const second = createRepositories(dbPath);
    openRepos.push(second);
    const persisted = await second.chatMemberStats.getMember('lark', 'oc_group_1', 'ou_alice');
    expect(persisted).toMatchObject({
      chatId: 'oc_group_1',
      senderId: 'ou_alice',
      senderName: 'Alice',
      messageCount: 1,
      interactionCount: 1,
      activeDays: 1
    });
  });

  it('deduplicates messageId across retries, combined passive+turn events, and concurrent DB connections', async () => {
    const dbPath = createTempDbPath();
    const connA = createRepositories(dbPath);
    const connB = createRepositories(dbPath);
    openRepos.push(connA, connB);

    // 1. Waking turn counts both message + turn once; duplicate from another connection is ignored.
    const firstTurn = await connA.chatMemberStats.recordInteraction({
      channel: 'lark',
      chatId: 'oc_group_dup',
      senderId: 'ou_alice',
      senderName: 'Alice',
      eventKind: 'turn',
      eventId: 'om_100',
      alsoCountMessage: true,
      occurredAt: '2026-12-01T08:00:00.000Z'
    });
    expect(firstTurn.recorded).toBe(true);
    expect(firstTurn.record?.messageCount).toBe(1);
    expect(firstTurn.record?.interactionCount).toBe(1);

    const dupFromConnB = await connB.chatMemberStats.recordInteraction({
      channel: 'lark',
      chatId: 'oc_group_dup',
      senderId: 'ou_alice',
      senderName: 'Alice',
      eventKind: 'turn',
      eventId: 'om_100',
      alsoCountMessage: true,
      occurredAt: '2026-12-01T08:00:01.000Z'
    });
    expect(dupFromConnB.recorded).toBe(false);
    expect(dupFromConnB.deduplicated).toBe(true);
    expect(dupFromConnB.record?.messageCount).toBe(1);
    expect(dupFromConnB.record?.interactionCount).toBe(1);

    // A passive message replay for the same messageId must NOT double-count messageCount.
    const passiveReplay = await connB.chatMemberStats.recordInteraction({
      channel: 'lark',
      chatId: 'oc_group_dup',
      senderId: 'ou_alice',
      eventKind: 'message',
      eventId: 'om_100',
      occurredAt: '2026-12-01T08:00:02.000Z'
    });
    expect(passiveReplay.recorded).toBe(false);
    expect(passiveReplay.deduplicated).toBe(true);
    expect(passiveReplay.record?.messageCount).toBe(1);
    expect(passiveReplay.record?.interactionCount).toBe(1);

    // 2. Passive message recorded first, then promoted to turn with alsoCountMessage=true:
    // messageCount increments once (from passive), turn interaction increments once (no double messageCount!).
    const passiveFirst = await connA.chatMemberStats.recordInteraction({
      channel: 'lark',
      chatId: 'oc_group_dup',
      senderId: 'ou_alice',
      eventKind: 'message',
      eventId: 'om_200',
      occurredAt: '2026-12-01T09:00:00.000Z'
    });
    expect(passiveFirst.recorded).toBe(true);
    expect(passiveFirst.record?.messageCount).toBe(2);
    expect(passiveFirst.record?.interactionCount).toBe(1);

    const promotedTurn = await connB.chatMemberStats.recordInteraction({
      channel: 'lark',
      chatId: 'oc_group_dup',
      senderId: 'ou_alice',
      eventKind: 'turn',
      eventId: 'om_200',
      alsoCountMessage: true,
      occurredAt: '2026-12-01T09:00:01.000Z'
    });
    expect(promotedTurn.recorded).toBe(true);
    expect(promotedTurn.record?.messageCount).toBe(2);
    expect(promotedTurn.record?.interactionCount).toBe(2);

    // 3. Card action increments cardActionCount + interactionCount and deduplicates repeats.
    const cardAct = await connA.chatMemberStats.recordInteraction({
      channel: 'lark',
      chatId: 'oc_group_dup',
      senderId: 'ou_alice',
      eventKind: 'card_action',
      eventId: 'card_1:act_approve',
      occurredAt: '2026-12-01T09:05:00.000Z'
    });
    expect(cardAct.recorded).toBe(true);
    expect(cardAct.record?.cardActionCount).toBe(1);
    expect(cardAct.record?.interactionCount).toBe(3);

    const dupCardAct = await connB.chatMemberStats.recordInteraction({
      channel: 'lark',
      chatId: 'oc_group_dup',
      senderId: 'ou_alice',
      eventKind: 'card_action',
      eventId: 'card_1:act_approve',
      occurredAt: '2026-12-01T09:05:05.000Z'
    });
    expect(dupCardAct.recorded).toBe(false);
    expect(dupCardAct.deduplicated).toBe(true);
    expect(dupCardAct.record?.cardActionCount).toBe(1);
    expect(dupCardAct.record?.interactionCount).toBe(3);
  });

  it('enforces strict cross-chat and cross-sender isolation, deterministic ranking, activeDays tracking, and name hygiene', async () => {
    const repos = createRepositories(':memory:');
    openRepos.push(repos);

    // Alice interacts 3 times in chat A across 2 distinct days; Bob interacts 1 time; Carol interacts 1 time later.
    await repos.chatMemberStats.recordInteraction({
      channel: 'lark',
      chatId: 'oc_chat_a',
      senderId: 'ou_alice',
      senderName: 'Alice',
      eventKind: 'turn',
      eventId: 'a_1',
      alsoCountMessage: true,
      occurredAt: '2026-12-01T10:00:00.000Z'
    });
    // Raw open_id as senderName must NOT overwrite real display name 'Alice'.
    await repos.chatMemberStats.recordInteraction({
      channel: 'lark',
      chatId: 'oc_chat_a',
      senderId: 'ou_alice',
      senderName: 'ou_alice',
      eventKind: 'turn',
      eventId: 'a_2',
      alsoCountMessage: true,
      occurredAt: '2026-12-01T15:00:00.000Z'
    });
    await repos.chatMemberStats.recordInteraction({
      channel: 'lark',
      chatId: 'oc_chat_a',
      senderId: 'ou_alice',
      eventKind: 'turn',
      eventId: 'a_3',
      alsoCountMessage: true,
      occurredAt: '2026-12-02T09:00:00.000Z'
    });
    await repos.chatMemberStats.recordInteraction({
      channel: 'lark',
      chatId: 'oc_chat_a',
      senderId: 'ou_bob',
      senderName: 'Bob',
      eventKind: 'turn',
      eventId: 'b_1',
      alsoCountMessage: true,
      occurredAt: '2026-12-01T11:00:00.000Z'
    });
    await repos.chatMemberStats.recordInteraction({
      channel: 'lark',
      chatId: 'oc_chat_a',
      senderId: 'ou_carol',
      senderName: 'Carol',
      eventKind: 'turn',
      eventId: 'c_1',
      alsoCountMessage: true,
      occurredAt: '2026-12-02T12:00:00.000Z'
    });

    // Alice also interacts once in chat B — completely isolated from chat A.
    await repos.chatMemberStats.recordInteraction({
      channel: 'lark',
      chatId: 'oc_chat_b',
      senderId: 'ou_alice',
      senderName: 'Alice',
      eventKind: 'turn',
      eventId: 'b_chat_1',
      alsoCountMessage: true,
      occurredAt: '2026-12-03T08:00:00.000Z'
    });

    const aliceInA = await repos.chatMemberStats.getMember('lark', 'oc_chat_a', 'ou_alice');
    const aliceInB = await repos.chatMemberStats.getMember('lark', 'oc_chat_b', 'ou_alice');
    expect(aliceInA).toMatchObject({
      chatId: 'oc_chat_a',
      senderName: 'Alice',
      interactionCount: 3,
      messageCount: 3,
      activeDays: 2,
      rank: 1,
      chatMemberCount: 3
    });
    expect(aliceInB).toMatchObject({
      chatId: 'oc_chat_b',
      senderName: 'Alice',
      interactionCount: 1,
      messageCount: 1,
      activeDays: 1,
      rank: 1,
      chatMemberCount: 1
    });

    // Ranking tie-breaker: Carol (1 interaction, more recent) ranks #2 ahead of Bob (1 interaction, earlier) #3.
    const listA = await repos.chatMemberStats.listByChat('lark', 'oc_chat_a');
    expect(listA.totalMembers).toBe(3);
    expect(listA.totalInteractions).toBe(5);
    expect(listA.members.map(m => [m.senderId, m.rank])).toEqual([
      ['ou_alice', 1],
      ['ou_carol', 2],
      ['ou_bob', 3]
    ]);

    const chats = await repos.chatMemberStats.listChats('lark');
    expect(chats.map(c => c.chatId)).toEqual(['oc_chat_b', 'oc_chat_a']);
  });

  it('prunes expired records and dedup events, and supports chat/member erasure cleanly', async () => {
    const repos = createRepositories(':memory:');
    openRepos.push(repos);

    await repos.chatMemberStats.recordInteraction({
      channel: 'lark',
      chatId: 'oc_old',
      senderId: 'ou_old',
      senderName: 'Old Member',
      eventKind: 'turn',
      eventId: 'om_old',
      alsoCountMessage: true,
      occurredAt: '2026-01-01T00:00:00.000Z'
    });
    await repos.chatMemberStats.recordInteraction({
      channel: 'lark',
      chatId: 'oc_fresh',
      senderId: 'ou_fresh',
      senderName: 'Fresh Member',
      eventKind: 'turn',
      eventId: 'om_fresh',
      alsoCountMessage: true,
      occurredAt: '2026-12-25T00:00:00.000Z'
    });

    const pruned = await repos.chatMemberStats.pruneExpired({
      retentionDays: 90,
      dedupRetentionDays: 30,
      nowIso: '2026-12-30T00:00:00.000Z'
    });
    expect(pruned.deletedStats).toBe(1);
    expect(pruned.deletedEvents).toBeGreaterThanOrEqual(1);
    expect(await repos.chatMemberStats.getMember('lark', 'oc_old', 'ou_old')).toBeUndefined();
    expect(await repos.chatMemberStats.getMember('lark', 'oc_fresh', 'ou_fresh')).toBeDefined();

    // Delete single member
    const deletedMember = await repos.chatMemberStats.deleteMember('lark', 'ou_fresh', 'oc_fresh');
    expect(deletedMember.deletedStats).toBe(1);
    expect(await repos.chatMemberStats.getMember('lark', 'oc_fresh', 'ou_fresh')).toBeUndefined();

    // Clear entire chat
    await repos.chatMemberStats.recordInteraction({
      channel: 'lark',
      chatId: 'oc_clear',
      senderId: 'ou_u1',
      eventKind: 'turn',
      eventId: 'om_c1',
      alsoCountMessage: true
    });
    await repos.chatMemberStats.recordInteraction({
      channel: 'lark',
      chatId: 'oc_keep',
      senderId: 'ou_u2',
      eventKind: 'turn',
      eventId: 'om_k1',
      alsoCountMessage: true
    });
    const cleared = await repos.chatMemberStats.clearChat('lark', 'oc_clear');
    expect(cleared.deletedStats).toBe(1);
    expect(await repos.chatMemberStats.getMember('lark', 'oc_clear', 'ou_u1')).toBeUndefined();
    expect(await repos.chatMemberStats.getMember('lark', 'oc_keep', 'ou_u2')).toBeDefined();
  });
});
