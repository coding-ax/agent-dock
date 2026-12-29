import { describe, expect, it } from 'vitest';
import {
  BUILTIN_WAKE_COMMAND_MENTION_SELF_ID,
  BUILTIN_WAKE_COMMAND_PREFIX_AI_ID,
  WAKE_COMMANDS_SCHEMA_VERSION,
  type LarkAvatarConfig,
  type LarkAvatarWakeCommand
} from './types.js';
import {
  buildAvatarSessionSourceId,
  cloneWakeCommand,
  defaultWakeCommands,
  extractPrimaryTriggerPrefix,
  matchWakeCommand,
  matchWakeCommandByReactionEmoji,
  materializeWakeCommand,
  needsWakeCommandsMigration,
  normalizeWakeCommandsForRead,
  parseWakeCommandsForSave,
  propagateLegacyFlatPatchToWakeCommands,
  renderWakePromptTemplate,
  resolveEffectiveWakeConfig,
  resolveWakeCommandMatchMode,
  syncPrimaryPrefixToken
} from './wake-commands.js';

function makeBaseConfig(overrides: Partial<LarkAvatarConfig> = {}): LarkAvatarConfig {
  return {
    region: 'feishu',
    triggerPrefix: '/ai',
    contextMessages: 10,
    contextScope: 'anchor',
    replyInTopic: true,
    replyMode: 'direct',
    replyForwardMode: 'final_only',
    emojiReactions: false,
    messageRoute: 'avatar',
    reactionTriggerEnabled: false,
    reactionTriggerEmoji: '',
    reactionTriggerEmojis: [],
    reactionTriggerRoute: 'main',
    reactionTriggerIgnoreBots: true,
    reactionTriggerBotAppIds: [],
    reactionTriggerTargetScope: 'all_messages',
    reactionTriggerDirected: true,
    reactionTriggerMultiBotMode: 'ask',
    reactionSessionScope: 'chat',
    reactionReplyEnabled: false,
    reactionReplyMode: 'reply',
    replySignature: '—— 全局分身',
    agentTimeoutSeconds: 7_200,
    listening: true,
    listenChats: [],
    inboxMaxItems: 60,
    inboxCleanupWarnThreshold: 200,
    allowedSenders: [],
    agentId: 'codex',
    model: 'gpt-5.4',
    reasoningEffort: 'high',
    workspace: '/workspace/default',
    wakeCommandsVersion: WAKE_COMMANDS_SCHEMA_VERSION,
    wakeCommands: defaultWakeCommands('/ai'),
    ...overrides
  };
}

describe('lark-avatar wake-commands normalization, validation, merge & matching (#167)', () => {
  it('migrates legacy v0/v1 configs to v2 with materialized concrete values and respects v2 deletions', () => {
    const cmds = normalizeWakeCommandsForRead(undefined, '!bot');
    expect(cmds).toEqual([
      { id: BUILTIN_WAKE_COMMAND_PREFIX_AI_ID, kind: 'prefix', token: '!bot', enabled: true },
      { id: BUILTIN_WAKE_COMMAND_MENTION_SELF_ID, kind: 'mention', token: '@self', enabled: true }
    ]);
    expect(needsWakeCommandsMigration({ triggerPrefix: '/ai' })).toBe(true);
    expect(needsWakeCommandsMigration({ wakeCommandsVersion: 1, wakeCommands: cmds })).toBe(true);
    expect(needsWakeCommandsMigration({ wakeCommandsVersion: 2, wakeCommands: cmds })).toBe(true);
    expect(needsWakeCommandsMigration({ wakeCommandsVersion: 3, wakeCommands: cmds })).toBe(false);
    expect(needsWakeCommandsMigration({ wakeCommandsVersion: 3, wakeCommands: [] })).toBe(false);
    expect(needsWakeCommandsMigration({ wakeCommandsVersion: 3, wakeCommands: null })).toBe(true);

    // v1 -> v2 materialization fills concrete values without leaking cross-agent model/effort
    const cfg = makeBaseConfig();
    const materialized = normalizeWakeCommandsForRead([
      { id: 'prefix-ai', kind: 'prefix', token: '/ai', enabled: true },
      { id: 'mention-self', kind: 'mention', token: '@self', enabled: true, agentId: 'claude', contextMessages: 4 }
    ], { fallbackTriggerPrefix: '/ai', schemaVersion: 1, materializeFrom: cfg });
    expect(materialized[0]).toMatchObject({
      id: 'prefix-ai',
      agentId: 'codex',
      model: 'gpt-5.4',
      reasoningEffort: 'high',
      workspace: '/workspace/default',
      contextMessages: 10,
      replySignature: '—— 全局分身'
    });
    expect(materialized[0]?.sessionScope).toBeUndefined();
    expect(materialized[1]).toMatchObject({
      id: 'mention-self',
      agentId: 'claude',
      model: '',
      reasoningEffort: '',
      workspace: '/workspace/default',
      contextMessages: 4,
      replySignature: '—— 全局分身'
    });

    // v2 read respects deleted built-ins and empty lists without resurrecting /ai or @self
    expect(normalizeWakeCommandsForRead([], { schemaVersion: 2 })).toEqual([]);
    expect(normalizeWakeCommandsForRead([
      { id: 'prefix-ask', kind: 'prefix', token: '/ask', enabled: true, agentId: 'claude' }
    ], { schemaVersion: 2 })).toEqual([
      { id: 'prefix-ask', kind: 'prefix', token: '/ask', enabled: true, agentId: 'claude' }
    ]);
  });

  it('allows deleting built-in /ai and @self or saving empty wakeCommands on save (#171)', () => {
    const customOnly = parseWakeCommandsForSave([
      { id: 'prefix-ask', kind: 'prefix', token: '/ask', label: '快捷问答', enabled: true, agentId: 'claude', contextMessages: 4 }
    ]);
    expect(customOnly).toEqual([
      { id: 'prefix-ask', kind: 'prefix', token: '/ask', label: '快捷问答', enabled: true, agentId: 'claude', contextMessages: 4 }
    ]);
    expect(extractPrimaryTriggerPrefix(customOnly)).toBe('/ask');

    const empty = parseWakeCommandsForSave([]);
    expect(empty).toEqual([]);
    expect(extractPrimaryTriggerPrefix(empty)).toBe('');

    // Prefers first enabled prefix over earlier disabled prefix
    expect(extractPrimaryTriggerPrefix([
      { id: 'prefix-ai', kind: 'prefix', token: '/ai', enabled: false },
      { id: 'prefix-ask', kind: 'prefix', token: '/ask', enabled: true }
    ])).toBe('/ask');

    // materializeWakeCommand + propagateLegacyFlatPatchToWakeCommands preserve per-command customizations
    const prev = makeBaseConfig();
    const next = { ...prev, model: 'gpt-5-mini', replyMode: 'quote' as const };
    const seeded = [
      materializeWakeCommand({ id: 'prefix-ai', kind: 'prefix', token: '/ai', enabled: true }, prev),
      materializeWakeCommand({ id: 'mention-self', kind: 'mention', token: '@self', enabled: true, agentId: 'claude', model: 'claude-sonnet-4-6', replyMode: 'thread' }, prev)
    ];
    const propagated = propagateLegacyFlatPatchToWakeCommands(seeded, prev, next, { model: 'gpt-5-mini', replyMode: 'quote' });
    expect(propagated[0]).toMatchObject({ agentId: 'codex', model: 'gpt-5-mini', replyMode: 'quote' });
    expect(propagated[1]).toMatchObject({ agentId: 'claude', model: 'claude-sonnet-4-6', replyMode: 'thread' });
  });

  it('deduplicates corrupt/duplicate persisted entries while preserving custom prefix commands', () => {
    const cmds = normalizeWakeCommandsForRead([
      { id: 'prefix-ai', kind: 'prefix', token: '/ai', enabled: true, contextMessages: 99 },
      { id: 'prefix-ai', kind: 'prefix', token: '/dup-id', enabled: false },
      { id: 'prefix-dup-token', kind: 'prefix', token: '/ai', enabled: true },
      { id: 'prefix-ask', kind: 'prefix', token: '/ask', enabled: true, model: 'claude-haiku-4-5', contextMessages: 0 },
      { id: 'mention-self', kind: 'mention', token: '@anything', enabled: false },
      { id: 'mention-extra', kind: 'mention', token: '@self', enabled: true }
    ], '/ai');

    expect(cmds).toEqual([
      { id: 'prefix-ai', kind: 'prefix', token: '/ai', enabled: true, contextMessages: 50 },
      { id: 'prefix-ask', kind: 'prefix', token: '/ask', enabled: true, model: 'claude-haiku-4-5', contextMessages: 1 },
      { id: 'mention-self', kind: 'mention', token: '@self', enabled: false }
    ]);
  });

  it('strictly validates wakeCommands on save and allows null to clear overrides', () => {
    const saved = parseWakeCommandsForSave([
      {
        id: 'prefix-ai',
        kind: 'prefix',
        token: ' /code ',
        enabled: true,
        agentId: 'codex',
        model: null,
        contextMessages: 20,
        messageRoute: 'main',
        replySignature: ''
      },
      {
        id: 'mention-self',
        kind: 'mention',
        token: '@ignored',
        enabled: true,
        agentId: 'claude',
        model: 'claude-sonnet-4-6',
        sessionScope: 'thread',
        replyMode: 'thread'
      },
      {
        id: 'prefix-ask',
        kind: 'prefix',
        token: '/ask',
        enabled: true,
        contextMessages: 3,
        replyForwardMode: 'all'
      }
    ], undefined, '/ai');

    expect(saved).toEqual([
      {
        id: 'prefix-ai',
        kind: 'prefix',
        token: '/code',
        enabled: true,
        agentId: 'codex',
        contextMessages: 20,
        messageRoute: 'main',
        replySignature: ''
      },
      {
        id: 'mention-self',
        kind: 'mention',
        token: '@self',
        enabled: true,
        agentId: 'claude',
        model: 'claude-sonnet-4-6',
        sessionScope: 'thread',
        replyMode: 'thread'
      },
      {
        id: 'prefix-ask',
        kind: 'prefix',
        token: '/ask',
        enabled: true,
        contextMessages: 3,
        replyForwardMode: 'all'
      }
    ]);
    expect(extractPrimaryTriggerPrefix(saved)).toBe('/code');

    // Invalid payloads throw 400 INVALID_WAKE_COMMANDS
    expect(() => parseWakeCommandsForSave('bad', undefined, '/ai')).toThrow(/数组/);
    expect(() => parseWakeCommandsForSave([{ id: 'prefix-ai', kind: 'prefix', token: '/a b', enabled: true }], undefined, '/ai')).toThrow(/空格/);
    expect(() => parseWakeCommandsForSave([{ id: 'prefix-ai', kind: 'prefix', token: '@me', enabled: true }], undefined, '/ai')).toThrow(/@/);
    expect(() => parseWakeCommandsForSave([
      { id: 'prefix-ai', kind: 'prefix', token: '/ai', enabled: true },
      { id: 'prefix-2', kind: 'prefix', token: '/ai', enabled: true }
    ], undefined, '/ai')).toThrow(/重复/);
    expect(() => parseWakeCommandsForSave([
      { id: 'mention-self', kind: 'mention', token: '@self', enabled: true },
      { id: 'mention-2', kind: 'mention', token: '@self', enabled: true }
    ], undefined, '/ai')).toThrow(/@提及/);
    expect(() => parseWakeCommandsForSave([
      { id: 'prefix-ai', kind: 'prefix', token: '/ai', enabled: true, contextMessages: 99 }
    ], undefined, '/ai')).toThrow(/contextMessages/);
    expect(() => parseWakeCommandsForSave([
      { id: 'prefix-ai', kind: 'prefix', token: '/ai', enabled: true, sessionScope: 'bad' }
    ], undefined, '/ai')).toThrow(/sessionScope/);
  });

  it('syncs flat triggerPrefix into prefix-ai and rejects collision with custom commands', () => {
    const existing: LarkAvatarWakeCommand[] = [
      { id: 'prefix-ai', kind: 'prefix', token: '/ai', enabled: true, model: 'gpt-5.4' },
      { id: 'mention-self', kind: 'mention', token: '@self', enabled: true, replyMode: 'thread' },
      { id: 'prefix-ask', kind: 'prefix', token: '/ask', enabled: true }
    ];
    const synced = syncPrimaryPrefixToken(existing, '/bot');
    expect(synced[0]).toMatchObject({ id: 'prefix-ai', token: '/bot', model: 'gpt-5.4' });
    expect(synced[1]).toMatchObject({ id: 'mention-self', replyMode: 'thread' });
    expect(() => syncPrimaryPrefixToken(existing, '/ask')).toThrow(/已被其他唤醒指令/);
  });

  it('merges global defaults with per-command overrides and prevents cross-agent model leakage', () => {
    const cfg = makeBaseConfig();

    // No overrides -> identical to global defaults
    const inherited = resolveEffectiveWakeConfig(cfg, {
      id: 'prefix-ai',
      kind: 'prefix',
      token: '/ai',
      enabled: true
    });
    expect(inherited).toMatchObject({
      wakeCommandId: 'prefix-ai',
      agentId: 'codex',
      model: 'gpt-5.4',
      reasoningEffort: 'high',
      workspace: '/workspace/default',
      agentTimeoutSeconds: 7_200,
      contextMessages: 10,
      contextScope: 'anchor',
      messageRoute: 'avatar',
      replyMode: 'direct',
      replyInTopic: true,
      replyForwardMode: 'final_only',
      replySignature: '—— 全局分身'
    });
    expect(inherited.sessionScope).toBeUndefined();

    // Different agent WITHOUT model/reasoningEffort -> does NOT inherit codex's gpt-5.4 / high!
    const switchedAgent = resolveEffectiveWakeConfig(cfg, {
      id: 'mention-self',
      kind: 'mention',
      token: '@self',
      enabled: true,
      agentId: 'claude',
      contextMessages: 3,
      replyMode: 'thread',
      replySignature: ''
    });
    expect(switchedAgent).toMatchObject({
      wakeCommandId: 'mention-self',
      agentId: 'claude',
      model: '',
      reasoningEffort: '',
      workspace: '/workspace/default',
      contextMessages: 3,
      replyMode: 'thread',
      replySignature: ''
    });

    // Same agent with model override -> keeps global reasoningEffort
    const sameAgentModel = resolveEffectiveWakeConfig(cfg, {
      id: 'mention-self',
      kind: 'mention',
      token: '@self',
      enabled: true,
      model: 'gpt-5-mini'
    });
    expect(sameAgentModel).toMatchObject({
      agentId: 'codex',
      model: 'gpt-5-mini',
      reasoningEffort: 'high'
    });
  });

  it('matches deterministically with priority: longest prefix > shorter prefix > @mention, respecting enabled & boundaries', () => {
    const commands: LarkAvatarWakeCommand[] = [
      { id: 'prefix-ai', kind: 'prefix', token: '/ai', enabled: true },
      { id: 'prefix-ai-fast', kind: 'prefix', token: '/ai-fast', enabled: true },
      { id: 'prefix-ask', kind: 'prefix', token: '/ask', enabled: false },
      { id: 'mention-self', kind: 'mention', token: '@self', enabled: true }
    ];

    // Longest prefix wins over shorter prefix
    expect(matchWakeCommand(
      { content: '/ai-fast 帮我查日志', atMe: true, atUserIds: ['42'] },
      commands,
      '42',
      '张三'
    )).toMatchObject({
      command: { id: 'prefix-ai-fast' },
      prompt: '帮我查日志',
      matchedBy: 'prefix'
    });

    // Prefix beats @mention even when atMe is true
    expect(matchWakeCommand(
      { content: '/ai @张三 总结讨论', atMe: true, atUserIds: ['42'] },
      commands,
      '42',
      '张三'
    )).toMatchObject({
      command: { id: 'prefix-ai' },
      prompt: '@张三 总结讨论',
      matchedBy: 'prefix'
    });

    // Word boundary: /ai does NOT swallow /ai-other or /ai2
    expect(matchWakeCommand(
      { content: '/ai-other 测试', atMe: false, atUserIds: [] },
      commands,
      '42',
      '张三'
    )).toBeUndefined();
    expect(matchWakeCommand(
      { content: '/ai2 测试', atMe: false, atUserIds: [] },
      commands,
      '42',
      '张三'
    )).toBeUndefined();
    // Punctuation boundary after prefix still works
    expect(matchWakeCommand(
      { content: '/ai：帮我看下', atMe: false, atUserIds: [] },
      commands,
      '42',
      '张三'
    )).toMatchObject({
      command: { id: 'prefix-ai' },
      prompt: '帮我看下'
    });

    // Disabled prefix command does not trigger
    expect(matchWakeCommand(
      { content: '/ask 问题', atMe: false, atUserIds: [] },
      commands,
      '42',
      '张三'
    )).toBeUndefined();

    // @mention triggers only when atMe or atUserIds matches selfId
    expect(matchWakeCommand(
      { content: '@张三：简短回答', atMe: true, atUserIds: ['42'] },
      commands,
      '42',
      '张三'
    )).toMatchObject({
      command: { id: 'mention-self' },
      prompt: '简短回答',
      matchedBy: 'mention'
    });
    expect(matchWakeCommand(
      { content: '@李四 帮我看下', atMe: false, atUserIds: ['99'] },
      commands,
      '42',
      '张三'
    )).toBeUndefined();

    // Disabled @mention does not trigger
    const mentionDisabled = commands.map(c => c.id === 'mention-self' ? { ...c, enabled: false } : c);
    expect(matchWakeCommand(
      { content: '@张三 简短回答', atMe: true, atUserIds: ['42'] },
      mentionDisabled,
      '42',
      '张三'
    )).toBeUndefined();
  });

  it('preserves legacy sessionSourceId when sessionScope is unset and isolates per wakeCommand when set', () => {
    const legacyAi = buildAvatarSessionSourceId({
      chatId: 'oc_group',
      threadKey: 'lark:oc_group:omt_1',
      messageId: 'om_1',
      agentId: 'codex',
      cwd: '/work',
      model: 'gpt-5',
      reasoningEffort: '',
      contextScope: 'anchor',
      wakeCommandId: 'prefix-ai'
    });
    const legacyMention = buildAvatarSessionSourceId({
      chatId: 'oc_group',
      threadKey: 'lark:oc_group:omt_1',
      messageId: 'om_2',
      agentId: 'codex',
      cwd: '/work',
      model: 'gpt-5',
      reasoningEffort: '',
      contextScope: 'anchor',
      wakeCommandId: 'mention-self'
    });
    // Without explicit sessionScope, same model/agent shares exact legacy sessionSourceId
    expect(legacyAi).toBe(legacyMention);
    expect(legacyAi.startsWith('lark:oc_group:omt_1#')).toBe(true);

    // With explicit sessionScope='thread', /ai and @me are isolated from each other
    const threadAi = buildAvatarSessionSourceId({
      chatId: 'oc_group',
      threadKey: 'lark:oc_group:omt_1',
      messageId: 'om_1',
      agentId: 'codex',
      cwd: '/work',
      model: 'gpt-5',
      reasoningEffort: '',
      contextScope: 'anchor',
      sessionScope: 'thread',
      wakeCommandId: 'prefix-ai'
    });
    const threadMention = buildAvatarSessionSourceId({
      chatId: 'oc_group',
      threadKey: 'lark:oc_group:omt_1',
      messageId: 'om_2',
      agentId: 'codex',
      cwd: '/work',
      model: 'gpt-5',
      reasoningEffort: '',
      contextScope: 'anchor',
      sessionScope: 'thread',
      wakeCommandId: 'mention-self'
    });
    expect(threadAi).not.toBe(threadMention);
    expect(threadAi).not.toBe(legacyAi);

    // With sessionScope='message', every message gets its own isolated session
    const msg1 = buildAvatarSessionSourceId({
      chatId: 'oc_group',
      threadKey: 'lark:oc_group',
      messageId: 'om_1',
      agentId: 'codex',
      cwd: '/work',
      model: 'gpt-5',
      reasoningEffort: '',
      contextScope: 'anchor',
      sessionScope: 'message',
      wakeCommandId: 'mention-self'
    });
    const msg2 = buildAvatarSessionSourceId({
      chatId: 'oc_group',
      threadKey: 'lark:oc_group',
      messageId: 'om_2',
      agentId: 'codex',
      cwd: '/work',
      model: 'gpt-5',
      reasoningEffort: '',
      contextScope: 'anchor',
      sessionScope: 'message',
      wakeCommandId: 'mention-self'
    });
    expect(msg1).not.toBe(msg2);
    expect(msg1.startsWith('lark:oc_group:msg:om_1#')).toBe(true);
    expect(msg2.startsWith('lark:oc_group:msg:om_2#')).toBe(true);

    // Custom wake commands isolate by wakeCommandId even when sessionScope is omitted (#196)
    const customCmdA = buildAvatarSessionSourceId({
      chatId: 'oc_group',
      threadKey: 'lark:oc_group',
      messageId: 'om_a',
      agentId: 'codex',
      cwd: '/work',
      model: 'gpt-5',
      reasoningEffort: '',
      contextScope: 'anchor',
      wakeCommandId: 'cmd-a'
    });
    const customCmdB = buildAvatarSessionSourceId({
      chatId: 'oc_group',
      threadKey: 'lark:oc_group',
      messageId: 'om_b',
      agentId: 'codex',
      cwd: '/work',
      model: 'gpt-5',
      reasoningEffort: '',
      contextScope: 'anchor',
      wakeCommandId: 'cmd-b'
    });
    expect(customCmdA).not.toBe(customCmdB);
    expect(customCmdA).not.toBe(legacyAi);
    expect(customCmdB).not.toBe(legacyMention);
  });

  it('normalizes, validates mutual exclusion, clones, matches reactionEmojis & renders promptTemplate per wake command', () => {
    // 1. Strict save normalizes aliases/casing, preserves promptTemplate, and rejects cross-command emoji conflicts
    const saved = parseWakeCommandsForSave([
      {
        id: 'prefix-review',
        kind: 'prefix',
        token: '/review',
        label: '代码评审',
        enabled: true,
        reactionEmojis: ['🔥', ':ok:', 'fire'],
        promptTemplate: '请按严格标准评审以下代码变更：\n{{content}}',
        agentId: 'claude',
        model: 'claude-sonnet-4-6'
      },
      {
        id: 'prefix-summary',
        kind: 'prefix',
        token: '/summary',
        enabled: false,
        reactionEmojis: ['✅'],
        promptTemplate: '总结为 3 条要点'
      }
    ]);
    expect(saved).toEqual([
      {
        id: 'prefix-review',
        kind: 'prefix',
        token: '/review',
        label: '代码评审',
        enabled: true,
        reactionEmojis: ['Fire', 'OK'],
        promptTemplate: '请按严格标准评审以下代码变更：\n{{content}}',
        agentId: 'claude',
        model: 'claude-sonnet-4-6'
      },
      {
        id: 'prefix-summary',
        kind: 'prefix',
        token: '/summary',
        enabled: false,
        reactionEmojis: ['DONE'],
        promptTemplate: '总结为 3 条要点'
      }
    ]);

    // Deep clone preserves arrays independently
    const cloned = cloneWakeCommand(saved[0]!);
    cloned.reactionEmojis?.push('HEART');
    expect(saved[0]?.reactionEmojis).toEqual(['Fire', 'OK']);

    // Mutual exclusion across wake commands (including case/unicode alias and disabled command)
    expect(() => parseWakeCommandsForSave([
      { id: 'prefix-review', kind: 'prefix', token: '/review', label: '代码评审', enabled: true, reactionEmojis: ['Fire'] },
      { id: 'prefix-summary', kind: 'prefix', token: '/summary', label: '群聊总结', enabled: false, reactionEmojis: ['🔥'] }
    ])).toThrow(/Fire.*代码评审.*群聊总结/);

    // Invalid emoji and overflow rejected
    expect(() => parseWakeCommandsForSave([
      { id: 'prefix-review', kind: 'prefix', token: '/review', enabled: true, reactionEmojis: ['无效中文'] }
    ])).toThrow(/无效的飞书表情/);
    expect(() => parseWakeCommandsForSave([
      {
        id: 'prefix-review',
        kind: 'prefix',
        token: '/review',
        enabled: true,
        reactionEmojis: Array.from({ length: 11 }, (_, idx) => `Custom_${idx}`)
      }
    ])).toThrow(/最多配置 10 个/);

    // Lenient read deduplicates persisted duplicates across commands without crashing
    const readBack = normalizeWakeCommandsForRead([
      { id: 'prefix-a', kind: 'prefix', token: '/a', enabled: true, reactionEmojis: ['fire', 'OK'] },
      { id: 'prefix-b', kind: 'prefix', token: '/b', enabled: true, reactionEmojis: ['🔥', 'DONE'] }
    ], { schemaVersion: 2 });
    expect(readBack[0]?.reactionEmojis).toEqual(['Fire', 'OK']);
    expect(readBack[1]?.reactionEmojis).toEqual(['DONE']);

    // Runtime matching ignores disabled commands and matches aliases
    expect(matchWakeCommandByReactionEmoji('🔥', saved)).toEqual({
      command: saved[0],
      emoji: 'Fire'
    });
    expect(matchWakeCommandByReactionEmoji(':ok:', saved)).toEqual({
      command: saved[0],
      emoji: 'OK'
    });
    expect(matchWakeCommandByReactionEmoji('DONE', saved)).toBeUndefined();
    expect(matchWakeCommandByReactionEmoji('HEART', saved)).toBeUndefined();

    // Template rendering supports {{content}}/{{message}}/{{emoji}}/{{command}} placeholders and embeddedContent detection
    expect(renderWakePromptTemplate('请翻译成英文：\n{{content}}', { content: '你好世界' })).toEqual({
      text: '请翻译成英文：\n你好世界',
      embeddedContent: true
    });
    expect(renderWakePromptTemplate('请总结要点（{{command}} / {{emoji}}）', { content: '本周完成了 A 和 B', command: '/summary', emoji: 'Fire' })).toEqual({
      text: '请总结要点（/summary / Fire）',
      embeddedContent: false
    });
    expect(renderWakePromptTemplate('   ', { content: 'ignored' })).toEqual({
      text: '',
      embeddedContent: false
    });

    // resolveEffectiveWakeConfig forwards promptTemplate
    const effective = resolveEffectiveWakeConfig(makeBaseConfig(), saved[0]!);
    expect(effective.promptTemplate).toBe('请按严格标准评审以下代码变更：\n{{content}}');
  });

  it('supports configurable matchMode (prefix / suffix / contains) with boundary checks, prompt stripping, priority, and strict save validation (#216)', () => {
    // Default / omitted matchMode resolves to 'prefix'
    expect(resolveWakeCommandMatchMode({ kind: 'prefix' })).toBe('prefix');
    expect(resolveWakeCommandMatchMode({ kind: 'mention', matchMode: 'contains' })).toBe('prefix');

    // Save validation accepts valid values, null clears, mention drops matchMode, invalid throws 400
    const saved = parseWakeCommandsForSave([
      { id: 'prefix-ai', kind: 'prefix', token: '/ai', enabled: true, matchMode: 'suffix' },
      { id: 'prefix-ask', kind: 'prefix', token: '/ask', enabled: true, matchMode: 'contains' },
      { id: 'prefix-go', kind: 'prefix', token: '/go', enabled: true, matchMode: null },
      { id: 'mention-self', kind: 'mention', token: '@self', enabled: true, matchMode: 'contains' }
    ]);
    expect(saved[0]?.matchMode).toBe('suffix');
    expect(saved[1]?.matchMode).toBe('contains');
    expect(saved[2]?.matchMode).toBeUndefined();
    expect(saved[3]?.matchMode).toBeUndefined();

    // Clone & materialize preserve matchMode on prefix rules only
    expect(cloneWakeCommand(saved[0]!).matchMode).toBe('suffix');
    expect(materializeWakeCommand(saved[1]!, makeBaseConfig()).matchMode).toBe('contains');
    expect(materializeWakeCommand(saved[2]!, makeBaseConfig()).matchMode).toBeUndefined();

    // Read normalization preserves valid matchMode and drops invalid legacy values gracefully
    const read = normalizeWakeCommandsForRead([
      { id: 'prefix-a', kind: 'prefix', token: '/a', enabled: true, matchMode: 'suffix' },
      { id: 'prefix-b', kind: 'prefix', token: '/b', enabled: true, matchMode: 'invalid' },
      { id: 'mention-self', kind: 'mention', token: '@self', enabled: true, matchMode: 'contains' }
    ], { schemaVersion: 2 });
    expect(read[0]?.matchMode).toBe('suffix');
    expect(read[1]?.matchMode).toBeUndefined();
    expect(read[2]?.matchMode).toBeUndefined();

    // Invalid matchMode on save throws 400 INVALID_WAKE_COMMANDS (including on mention)
    expect(() => parseWakeCommandsForSave([
      { id: 'prefix-ai', kind: 'prefix', token: '/ai', enabled: true, matchMode: 'regex' }
    ])).toThrow(/matchMode 只能是 prefix、suffix 或 contains/);
    expect(() => parseWakeCommandsForSave([
      { id: 'prefix-ai', kind: 'prefix', token: '/ai', enabled: true, matchMode: '' }
    ])).toThrow(/matchMode/);
    expect(() => parseWakeCommandsForSave([
      { id: 'mention-self', kind: 'mention', token: '@self', enabled: true, matchMode: 'fuzzy' }
    ])).toThrow(/matchMode/);

    // Suffix matching & boundary checks
    const suffixCmds: LarkAvatarWakeCommand[] = [
      { id: 'prefix-ai', kind: 'prefix', token: '/ai', enabled: true, matchMode: 'suffix' }
    ];
    expect(matchWakeCommand({ content: '帮我看下这个问题 /ai', atMe: false, atUserIds: [] }, suffixCmds, '42')).toMatchObject({
      command: { id: 'prefix-ai' },
      prompt: '帮我看下这个问题',
      matchedBy: 'prefix'
    });
    expect(matchWakeCommand({ content: '帮我看下这个问题，/ai', atMe: false, atUserIds: [] }, suffixCmds, '42')).toMatchObject({
      command: { id: 'prefix-ai' },
      prompt: '帮我看下这个问题'
    });
    expect(matchWakeCommand({ content: '帮我看下这个问题/ai', atMe: false, atUserIds: [] }, suffixCmds, '42')).toMatchObject({
      command: { id: 'prefix-ai' },
      prompt: '帮我看下这个问题'
    });
    expect(matchWakeCommand({ content: '帮我看下这个问题：/ai', atMe: false, atUserIds: [] }, suffixCmds, '42')).toMatchObject({
      command: { id: 'prefix-ai' },
      prompt: '帮我看下这个问题'
    });
    expect(matchWakeCommand({ content: '/ai', atMe: false, atUserIds: [] }, suffixCmds, '42')).toMatchObject({
      command: { id: 'prefix-ai' },
      prompt: ''
    });
    // Suffix rejects mid-string, URL paths, double slash, and word-attached endings
    expect(matchWakeCommand({ content: '/ai 帮我看下', atMe: false, atUserIds: [] }, suffixCmds, '42')).toBeUndefined();
    expect(matchWakeCommand({ content: 'https://example.com/foo/ai', atMe: false, atUserIds: [] }, suffixCmds, '42')).toBeUndefined();
    expect(matchWakeCommand({ content: 'https://example.com/ai', atMe: false, atUserIds: [] }, suffixCmds, '42')).toBeUndefined();
    expect(matchWakeCommand({ content: 'file:/ai', atMe: false, atUserIds: [] }, suffixCmds, '42')).toBeUndefined();
    expect(matchWakeCommand({ content: 'dir//ai', atMe: false, atUserIds: [] }, suffixCmds, '42')).toBeUndefined();
    expect(matchWakeCommand({ content: 'hello/ai', atMe: false, atUserIds: [] }, suffixCmds, '42')).toBeUndefined();

    // Non-slash token suffix rejects compound English word endings
    const wordSuffix: LarkAvatarWakeCommand[] = [
      { id: 'prefix-word', kind: 'prefix', token: 'ai', enabled: true, matchMode: 'suffix' }
    ];
    expect(matchWakeCommand({ content: 'helloai', atMe: false, atUserIds: [] }, wordSuffix, '42')).toBeUndefined();
    expect(matchWakeCommand({ content: 'my-ai', atMe: false, atUserIds: [] }, wordSuffix, '42')).toBeUndefined();
    expect(matchWakeCommand({ content: '帮我总结 ai', atMe: false, atUserIds: [] }, wordSuffix, '42')).toMatchObject({
      prompt: '帮我总结'
    });

    // Contains matching, boundary checks, and clean prompt stripping
    const containsCmds: LarkAvatarWakeCommand[] = [
      { id: 'prefix-ai', kind: 'prefix', token: '/ai', enabled: true, matchMode: 'contains' }
    ];
    expect(matchWakeCommand({ content: '帮我看下 /ai 这个报错', atMe: false, atUserIds: [] }, containsCmds, '42')).toMatchObject({
      command: { id: 'prefix-ai' },
      prompt: '帮我看下 这个报错',
      matchedBy: 'prefix'
    });
    expect(matchWakeCommand({ content: '帮我看下，/ai，这个报错', atMe: false, atUserIds: [] }, containsCmds, '42')).toMatchObject({
      prompt: '帮我看下 这个报错'
    });
    expect(matchWakeCommand({ content: '帮我/ai看下', atMe: false, atUserIds: [] }, containsCmds, '42')).toMatchObject({
      prompt: '帮我看下'
    });
    expect(matchWakeCommand({ content: 'check /ai this error', atMe: false, atUserIds: [] }, containsCmds, '42')).toMatchObject({
      prompt: 'check this error'
    });
    expect(matchWakeCommand({ content: '第一行 /ai\n第二行', atMe: false, atUserIds: [] }, containsCmds, '42')).toMatchObject({
      prompt: '第一行\n第二行'
    });
    expect(matchWakeCommand({ content: '看看 /ai？', atMe: false, atUserIds: [] }, containsCmds, '42')).toMatchObject({
      prompt: '看看？'
    });
    // Contains rejects URL fragments, path segments, file extensions, and /ai-fast / /ai2
    expect(matchWakeCommand({ content: '看看 https://example.com/ai/docs 这里', atMe: false, atUserIds: [] }, containsCmds, '42')).toBeUndefined();
    expect(matchWakeCommand({ content: '看看 https://example.com/foo/ai?x=1', atMe: false, atUserIds: [] }, containsCmds, '42')).toBeUndefined();
    expect(matchWakeCommand({ content: '请查看 /ai/config.yaml', atMe: false, atUserIds: [] }, containsCmds, '42')).toBeUndefined();
    expect(matchWakeCommand({ content: '修改 /ai.ts 文件', atMe: false, atUserIds: [] }, containsCmds, '42')).toBeUndefined();
    expect(matchWakeCommand({ content: '试试 /ai-fast 模式', atMe: false, atUserIds: [] }, containsCmds, '42')).toBeUndefined();
    expect(matchWakeCommand({ content: '升级到 /ai2 了', atMe: false, atUserIds: [] }, containsCmds, '42')).toBeUndefined();
    // Skips invalid URL match and finds later valid standalone token
    expect(matchWakeCommand({ content: '看看 https://example.com/foo/ai 然后 /ai 总结', atMe: false, atUserIds: [] }, containsCmds, '42')).toMatchObject({
      prompt: '看看 https://example.com/foo/ai 然后 总结'
    });

    // Priority: longer token wins; same length prefers prefix > suffix > contains > config order
    const mixedCmds: LarkAvatarWakeCommand[] = [
      { id: 'prefix-ai', kind: 'prefix', token: '/ai', enabled: true, matchMode: 'contains' },
      { id: 'prefix-go', kind: 'prefix', token: '/go', enabled: true, matchMode: 'prefix' },
      { id: 'prefix-ai-fast', kind: 'prefix', token: '/ai-fast', enabled: true, matchMode: 'suffix' }
    ];
    expect(matchWakeCommand({ content: '/go 帮我看下 /ai', atMe: false, atUserIds: [] }, mixedCmds, '42')).toMatchObject({
      command: { id: 'prefix-go' },
      prompt: '帮我看下 /ai'
    });
    expect(matchWakeCommand({ content: '/go 帮我查下 /ai-fast', atMe: false, atUserIds: [] }, mixedCmds, '42')).toMatchObject({
      command: { id: 'prefix-ai-fast' },
      prompt: '/go 帮我查下'
    });
  });

  it('migrates legacy global ack reaction into per-command concrete values, validates save input strictly, and resolves independently per command', () => {
    // 1. v2 -> v3 backfill preserves deleted built-ins & empty list while materializing legacy global ack reaction
    const legacyGlobalOff = makeBaseConfig({ emojiReactions: false, ackReactionEmoji: 'Typing' });
    const migratedV2 = normalizeWakeCommandsForRead(
      [
        { id: 'prefix-ask', kind: 'prefix', token: '/ask', enabled: true, agentId: 'claude' },
        { id: 'mention-self', kind: 'mention', token: '@self', enabled: true, emojiReactions: true, ackReactionEmoji: 'OK' }
      ],
      { fallbackTriggerPrefix: '/ai', schemaVersion: 2, materializeFrom: legacyGlobalOff }
    );
    expect(migratedV2).toEqual([
      { id: 'prefix-ask', kind: 'prefix', token: '/ask', enabled: true, agentId: 'claude', emojiReactions: false, ackReactionEmoji: 'Typing' },
      { id: 'mention-self', kind: 'mention', token: '@self', enabled: true, emojiReactions: true, ackReactionEmoji: 'OK' }
    ]);
    expect(normalizeWakeCommandsForRead([], { schemaVersion: 2, materializeFrom: legacyGlobalOff })).toEqual([]);

    // 2. parseWakeCommandsForSave normalizes valid per-command ack reactions and rejects invalid payloads with 400
    const parsed = parseWakeCommandsForSave([
      { id: 'prefix-ai', kind: 'prefix', token: '/ai', enabled: true, emojiReactions: true, ackReactionEmoji: 'onit' },
      { id: 'prefix-ask', kind: 'prefix', token: '/ask', enabled: true, emojiReactions: false, ackReactionEmoji: '' },
      { id: 'mention-self', kind: 'mention', token: '@self', enabled: true, emojiReactions: true, ackReactionEmoji: '👍' }
    ]);
    expect(parsed).toEqual([
      { id: 'prefix-ai', kind: 'prefix', token: '/ai', enabled: true, emojiReactions: true, ackReactionEmoji: 'OnIt' },
      { id: 'prefix-ask', kind: 'prefix', token: '/ask', enabled: true, emojiReactions: false, ackReactionEmoji: 'OnIt' },
      { id: 'mention-self', kind: 'mention', token: '@self', enabled: true, emojiReactions: true, ackReactionEmoji: 'THUMBSUP' }
    ]);

    expect(() => parseWakeCommandsForSave([
      { id: 'prefix-ai', kind: 'prefix', token: '/ai', enabled: true, emojiReactions: 'yes' }
    ])).toThrow(/emojiReactions/);
    expect(() => parseWakeCommandsForSave([
      { id: 'prefix-ai', kind: 'prefix', token: '/ai', enabled: true, ackReactionEmoji: '两个表情' }
    ])).toThrow(/确认表情/);
    expect(() => parseWakeCommandsForSave([
      { id: 'prefix-ai', kind: 'prefix', token: '/ai', enabled: true, ackReactionEmoji: 123 }
    ])).toThrow(/确认表情/);

    // 3. resolveEffectiveWakeConfig honors per-command settings over legacy global values
    const globalOff = makeBaseConfig({ emojiReactions: false, ackReactionEmoji: 'OnIt' });
    const effectiveOn = resolveEffectiveWakeConfig(globalOff, {
      id: 'mention-self',
      kind: 'mention',
      token: '@self',
      enabled: true,
      emojiReactions: true,
      ackReactionEmoji: 'Typing'
    });
    expect(effectiveOn).toMatchObject({ emojiReactions: true, ackReactionEmoji: 'Typing' });

    const globalOn = makeBaseConfig({ emojiReactions: true, ackReactionEmoji: 'Typing' });
    const effectiveOff = resolveEffectiveWakeConfig(globalOn, {
      id: 'prefix-ask',
      kind: 'prefix',
      token: '/ask',
      enabled: true,
      emojiReactions: false,
      ackReactionEmoji: 'OK'
    });
    expect(effectiveOff).toMatchObject({ emojiReactions: false, ackReactionEmoji: 'OK' });

    // 4. propagateLegacyFlatPatchToWakeCommands only updates rules matching prior baseline
    const prevBase = makeBaseConfig({ emojiReactions: true, ackReactionEmoji: 'OnIt' });
    const nextBase = makeBaseConfig({ emojiReactions: false, ackReactionEmoji: 'Typing' });
    const propagated = propagateLegacyFlatPatchToWakeCommands(
      [
        { id: 'prefix-ai', kind: 'prefix', token: '/ai', enabled: true, emojiReactions: true, ackReactionEmoji: 'OnIt' },
        { id: 'mention-self', kind: 'mention', token: '@self', enabled: true, emojiReactions: true, ackReactionEmoji: 'OK' }
      ],
      prevBase,
      nextBase,
      { emojiReactions: false, ackReactionEmoji: 'Typing' }
    );
    expect(propagated[0]).toMatchObject({ emojiReactions: false, ackReactionEmoji: 'Typing' });
    expect(propagated[1]).toMatchObject({ emojiReactions: false, ackReactionEmoji: 'OK' });
  });
});
