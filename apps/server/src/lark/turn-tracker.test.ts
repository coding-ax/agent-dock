import { describe, expect, it } from 'vitest';
import { isFinalGroupSend, LarkTurnTracker, matchesGroupSendScope } from './turn-tracker.js';

const base = {
  sessionId: 'ses_tracker',
  appId: 'cli_bot',
  chatId: 'oc_group',
  messageId: 'om_1',
  timestamp: 1_000
};

describe('LarkTurnTracker final delivery (#42)', () => {
  it('ignores progress messages for final-answer dedup until an explicit final send arrives', () => {
    const tracker = new LarkTurnTracker();
    tracker.recordGroupSend({ ...base, messageId: 'om_progress', timestamp: 1_100 });
    expect(tracker.hasGroupSendSince('ses_tracker', 'oc_group', 1_000)).toBe(false);
    expect(tracker.hasGroupSendSince('ses_tracker', 'oc_group', 1_000, undefined, { finalOnly: false })).toBe(true);

    tracker.recordGroupSend({ ...base, messageId: 'om_final', timestamp: 1_200, final: true });
    expect(tracker.hasGroupSendSince('ses_tracker', 'oc_group', 1_000)).toBe(true);
    expect(tracker.hasGroupSendSince('ses_tracker', 'oc_group', 1_300)).toBe(false);
  });

  it('never treats a cross-thread final send as delivered to the bound thread', () => {
    const tracker = new LarkTurnTracker();
    tracker.recordGroupSend({
      ...base,
      messageId: 'om_other_thread',
      timestamp: 1_100,
      final: true,
      replyTo: 'om_other_anchor',
      inThread: true,
      threadId: 'omt_other',
      rootId: 'om_other_anchor'
    });
    expect(tracker.hasGroupSendSince('ses_tracker', 'oc_group', 1_000, {
      threadScoped: true,
      threadId: 'omt_bound'
    })).toBe(false);
    expect(tracker.hasGroupSendSince('ses_tracker', 'oc_group', 1_000, {
      threadScoped: true,
      threadId: 'omt_other'
    })).toBe(true);
  });

  it('consumes both progress and final records at turn end so they cannot leak into the next turn', () => {
    const tracker = new LarkTurnTracker();
    tracker.recordGroupSend({ ...base, messageId: 'om_progress', timestamp: 1_100 });
    tracker.recordGroupSend({ ...base, messageId: 'om_final', timestamp: 1_200, final: true });
    tracker.consumeGroupSends('ses_tracker', 'oc_group', 1_300);
    expect(tracker.hasGroupSendSince('ses_tracker', 'oc_group', 1_000, undefined, { finalOnly: false })).toBe(false);
  });

  it('exposes final and scope predicates independently', () => {
    expect(isFinalGroupSend({ final: true })).toBe(true);
    expect(isFinalGroupSend({})).toBe(false);
    expect(matchesGroupSendScope(
      { chatId: 'oc_group', replyTo: 'om_anchor', inThread: true, threadId: 'omt_thread', rootId: 'om_anchor' },
      { chatId: 'oc_group', threadScoped: true, threadId: 'omt_thread' }
    )).toBe(true);
  });

  it('tracks live Lark dispatches, sends, plugin cards, and active reply turns in getActivitySnapshot()', () => {
    const tracker = new LarkTurnTracker();
    expect(tracker.getActivitySnapshot()).toEqual({
      pendingDispatches: 0,
      activeLarkSends: 0,
      inFlightPluginCards: 0,
      activeReplyTurns: 0
    });
    const endDispatch = tracker.beginLarkDispatch('ses_1');
    const endSend = tracker.beginLarkSend('ses_1');
    const claim = tracker.tryClaimOutputPluginCard({ sessionId: 'ses_1', taskId: 't_1', pluginId: 'ask-user-question', widgetId: 'w_1', chatId: 'oc_1' });
    tracker.setActiveSessionReplyContext('ses_1', {
      channel: 'lark',
      appId: 'cli_bot',
      chatId: 'oc_1',
      receiveId: 'oc_1',
      receiveIdType: 'chat_id',
      rootTurnTaskId: 't_1'
    });
    expect(tracker.getActivitySnapshot()).toEqual({
      pendingDispatches: 1,
      activeLarkSends: 1,
      inFlightPluginCards: 1,
      activeReplyTurns: 1
    });

    endDispatch();
    endSend();
    claim.markSent();
    tracker.clearActiveSessionReplyContext('ses_1', 't_1');
    expect(tracker.getActivitySnapshot()).toEqual({
      pendingDispatches: 0,
      activeLarkSends: 0,
      inFlightPluginCards: 0,
      activeReplyTurns: 0
    });
  });

  it('scopes getActiveSessionReplyContext strictly to the running turn and isolates Web/queued/supervision turns (#229)', async () => {
    const tracker = new LarkTurnTracker();
    tracker.recordTurnReplyContext('rt_a', {
      channel: 'lark',
      appId: 'cli_bot',
      chatId: 'oc_group_a',
      chatType: 'group',
      triggerMessageId: 'om_a',
      replyInThread: true,
      rootTurnTaskId: 'rt_a'
    });
    tracker.recordTurnReplyContext('rt_b', {
      channel: 'lark',
      appId: 'cli_bot',
      chatId: 'oc_group_b',
      chatType: 'group',
      triggerMessageId: 'om_b',
      replyInThread: false,
      rootTurnTaskId: 'rt_b'
    });

    // Running Group A turn -> resolves Group A and propagates threadId patch cleanly
    tracker.markTurnActive('ses_main', 'rt_a');
    tracker.updateTurnReplyContext('rt_a', { threadId: 'omt_a' }, 'ses_main');
    expect(tracker.getActiveSessionReplyContext('ses_main')).toMatchObject({
      chatId: 'oc_group_a',
      threadId: 'omt_a',
      rootTurnTaskId: 'rt_a'
    });
    expect(tracker.getActivitySnapshot().activeReplyTurns).toBe(1);

    // Clearing another queued turn must NOT clear active rt_a
    tracker.clearTurnActive('ses_main', 'rt_b');
    expect(tracker.getActiveSessionTurn('ses_main')).toBe('rt_a');

    // Web turn (no entry in turnReplyContexts) strictly returns undefined even if legacy context was set
    tracker.setActiveSessionReplyContext('ses_main', {
      channel: 'lark',
      appId: 'cli_bot',
      chatId: 'oc_group_a',
      chatType: 'group',
      rootTurnTaskId: 'rt_a'
    });
    tracker.markTurnActive('ses_main', 'rt_web');
    expect(tracker.getActiveSessionReplyContext('ses_main')).toBeUndefined();

    // Supervision dispatch barrier blocks waiters until released without marking task larkOwned
    const releaseSup = tracker.beginSupervisionDispatch('ses_main');
    expect(tracker.getActivitySnapshot().pendingDispatches).toBe(1);
    let resumed = false;
    const waitPromise = tracker.waitForPendingSupervisionDispatch('ses_main').then(() => { resumed = true; });
    await Promise.resolve();
    expect(resumed).toBe(false);
    releaseSup();
    await waitPromise;
    expect(resumed).toBe(true);
    expect(tracker.isLarkOwnedTask('rt_sup')).toBe(false);
    expect(tracker.getActivitySnapshot().pendingDispatches).toBe(0);
  });
});
