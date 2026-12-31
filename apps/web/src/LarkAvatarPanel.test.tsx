import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import type { LarkAvatarConfigRecord, LarkAvatarDraft, LarkAvatarInboxItem, LarkAvatarStatus, LarkAvatarWakeCommand } from './api';
import { TooltipProvider } from './HoverTooltip';
import { I18nProvider } from './i18n';
import { DraftBlock, LarkAvatarPanel } from './LarkAvatarPanel';
import { LarkAvatarWakeCommandEditor } from './LarkAvatarWakeCommandEditor';
import {
  createWakeCommandRule,
  prepareWakeCommandsForSave
} from './lark-avatar-config-form';
import { SettingsDeepLinkProvider } from './settings/settings-context';
import { searchSettingsItems } from './settings/settings-registry';

const CJK_RE = /[\u4e00-\u9fff]/;

const sampleAgents = [
  { id: 'codex', name: 'Codex', cwd: '/workspace/demo' },
  { id: 'claude', name: 'Claude Code', cwd: '/workspace/claude' }
];

function renderEditor(
  command: LarkAvatarWakeCommand,
  locale: 'zh-CN' | 'en-US',
  options: {
    hasMainSession?: boolean;
    tokenError?: string;
    reactionEmojisError?: string;
    promptTemplateError?: string;
    occupiedReactionEmojis?: Record<string, string>;
    isLastRule?: boolean;
  } = {}
) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } }
  });
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: qc },
      createElement(
        I18nProvider,
        { locale },
        createElement(
          TooltipProvider,
          null,
          createElement(LarkAvatarWakeCommandEditor, {
            command,
            onChange: () => undefined,
            onDelete: () => undefined,
            isLastRule: options.isLastRule ?? false,
            agents: sampleAgents,
            capabilities: { directoryPicker: true, workingDirectory: '/workspace/demo' },
            hasMainSession: options.hasMainSession ?? true,
            companionName: 'Kitten',
            accountName: 'AX',
            onAdoptMain: () => undefined,
            tokenError: options.tokenError,
            reactionEmojiError: options.reactionEmojisError,
            promptTemplateError: options.promptTemplateError,
            occupiedReactionEmojis: options.occupiedReactionEmojis,
            locale
          })
        )
      )
    )
  );
}

describe('LarkAvatarWakeCommandEditor component (#167 / #171)', () => {
  it('renders custom prefix rule directly with concrete values, delete control, zero virtual defaults, zero CJK leaks in en-US, and zero native <select>', () => {
    const askCmd: LarkAvatarWakeCommand = {
      id: 'prefix-ask',
      kind: 'prefix',
      token: '/ask',
      label: 'Quick Q&A',
      enabled: true,
      agentId: 'codex',
      model: 'gpt-5.4',
      reasoningEffort: 'medium',
      workspace: '/workspace/demo',
      agentTimeoutSeconds: 1800,
      contextMessages: 20,
      contextScope: 'anchor',
      messageRoute: 'main',
      replyMode: 'quote',
      replyInTopic: true,
      replyForwardMode: 'final_only',
      replySignature: ''
    };

    const zhHtml = renderEditor(askCmd, 'zh-CN', { hasMainSession: false });
    expect(zhHtml).toContain('data-testid="wake-command-editor-prefix-ask"');
    expect(zhHtml).toContain('data-testid="wake-command-token-input"');
    expect(zhHtml).toContain('data-testid="wake-command-label-input"');
    expect(zhHtml).toContain('data-testid="wake-command-delete-btn"');
    expect(zhHtml).toContain('data-testid="wake-command-effective-summary"');
    expect(zhHtml).toContain('data-testid="wake-command-missing-main-prefix-ask"');
    expect(zhHtml).toContain('1800');
    expect(zhHtml).toContain('/workspace/demo');
    // Zero inheritance / virtual default artifacts
    expect(zhHtml).not.toContain('跟随默认');
    expect(zhHtml).not.toContain('跟随全局默认');
    expect(zhHtml).not.toContain('全部恢复默认');
    expect(zhHtml).not.toContain('独立覆盖');
    expect(zhHtml).not.toMatch(/<select(?:\s|>)/i);

    const enHtml = renderEditor(askCmd, 'en-US', { hasMainSession: false });
    expect(enHtml).toContain('data-testid="wake-command-editor-prefix-ask"');
    expect(enHtml).toContain('Effective:');
    expect(enHtml).not.toContain('Follow Default');
    expect(enHtml).not.toContain('Follow Global Default');
    expect(enHtml).not.toMatch(/<select(?:\s|>)/i);
    expect(CJK_RE.test(enHtml), `en-US wake command editor leaked CJK: ${enHtml}`).toBe(false);
  });

  it('renders @self mention rule with 3 concrete sessionScope options and zero nested memory scope control', () => {
    const mentionCmd: LarkAvatarWakeCommand = {
      id: 'mention-self',
      kind: 'mention',
      token: '@self',
      enabled: true,
      agentId: 'claude',
      model: 'claude-sonnet-4-6',
      workspace: '/workspace/claude',
      agentTimeoutSeconds: 3600,
      contextMessages: 4,
      contextScope: 'anchor',
      messageRoute: 'avatar',
      sessionScope: 'thread',
      replyMode: 'thread',
      replyInTopic: true,
      replyForwardMode: 'all',
      replySignature: ''
    };

    const zhHtml = renderEditor(mentionCmd, 'zh-CN');
    expect(zhHtml).toContain('data-testid="wake-command-editor-mention-self"');
    expect(zhHtml).toContain('@self');
    expect(zhHtml).not.toContain('data-testid="wake-command-token-input"');
    expect(zhHtml).toContain('data-testid="wake-command-session-scope-mention-self"');
    expect(zhHtml).toContain('data-testid="wake-session-scope-mention-self-chat"');
    expect(zhHtml).toContain('data-testid="wake-session-scope-mention-self-thread"');
    expect(zhHtml).toContain('data-testid="wake-session-scope-mention-self-message"');
    expect(zhHtml).not.toContain('data-testid="wake-session-scope-mention-self-inherit"');
    expect(zhHtml).not.toContain('记忆范围（跟随默认模式）');
    expect(zhHtml).toContain('data-testid="wake-reply-mode-mention-self-thread"');
    expect(zhHtml).not.toContain('data-testid="wake-reply-mode-mention-self-inherit"');
    expect(zhHtml).not.toContain('data-testid="wake-reply-forward-mention-self-inherit"');
    expect(zhHtml).toContain('该规则自动回复时不附加任何署名');
    expect(zhHtml).not.toMatch(/<select(?:\s|>)/i);
  });

  it('supports Settings Center bilingual search for wake rules and clean add/delete list mutations', () => {
    const zhHits = searchSettingsItems('唤醒规则', { locale: 'zh-CN' });
    expect(zhHits.some(item => item.id === 'avatar-wake-commands' && item.category === 'lark-avatar')).toBe(true);
    const enHits = searchSettingsItems('wake rule', { locale: 'en-US' });
    expect(enHits.some(item => item.id === 'avatar-wake-commands' && item.category === 'lark-avatar')).toBe(true);

    const initial: LarkAvatarWakeCommand[] = [
      createWakeCommandRule({ kind: 'prefix', token: '/ai', existingCommands: [], fallbackAgentId: 'codex' }),
      createWakeCommandRule({ kind: 'mention', existingCommands: [{ id: 'prefix-ai', kind: 'prefix', token: '/ai', enabled: true }], fallbackAgentId: 'codex' })
    ];
    const addedAsk = createWakeCommandRule({
      kind: 'prefix',
      token: '/ask',
      existingCommands: initial,
      cloneFrom: initial[0],
      fallbackAgentId: 'codex'
    });
    const afterAdd = [...initial, addedAsk];
    expect(afterAdd.map(item => item.id)).toEqual(['prefix-ai', 'mention-self', 'prefix-ask']);

    // Deleting built-in /ai keeps remaining rules intact for save
    const afterDeleteBuiltin = prepareWakeCommandsForSave(afterAdd.filter(item => item.id !== 'prefix-ai'));
    expect(afterDeleteBuiltin.map(item => item.id)).toEqual(['mention-self', 'prefix-ask']);
  });
});

function renderAvatarSettingsPanel(
  locale: 'zh-CN' | 'en-US',
  configOverrides: Partial<LarkAvatarConfigRecord['config']> = {},
  options: { subTab?: 'settings' | 'chats'; inbox?: LarkAvatarInboxItem[]; drafts?: LarkAvatarDraft[] } = {}
): string {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } }
  });
  const statusData: LarkAvatarStatus = {
    configured: true,
    connected: true,
    live: true,
    listening: true,
    listeningDisabled: false,
    connectionState: 'connected',
    syncLoopActive: true,
    state: 'connected',
    region: 'feishu',
    account: { userId: 'ou_avatar_1', name: 'AX', email: 'ax@example.com' },
    listenChats: [],
    syncIntervalSeconds: 30,
    counts: { inbox: 0, action: 0, pendingDrafts: 0 }
  };
  const configData: LarkAvatarConfigRecord = {
    id: 'avatar_1',
    state: 'connected',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    account: { userId: 'ou_avatar_1', name: 'AX', email: 'ax@example.com' },
    config: {
      region: 'feishu',
      triggerPrefix: '/ai',
      contextMessages: 10,
      contextScope: 'anchor',
      replyInTopic: true,
      replyMode: 'direct',
      replyForwardMode: 'final_only',
      emojiReactions: true,
      ackReactionEmoji: 'OnIt',
      messageRoute: 'avatar',
      reactionTriggerEnabled: false,
      reactionTriggerEmoji: '',
      reactionTriggerEmojis: [],
      reactionTriggerRoute: 'main',
      reactionTriggerIgnoreBots: true,
      reactionReplyEnabled: false,
      reactionReplyMode: 'reply',
      replySignature: '',
      agentTimeoutSeconds: 7200,
      listening: true,
      listenChats: [],
      inboxMaxItems: 60,
      inboxCleanupWarnThreshold: 200,
      allowedSenders: [],
      agentId: 'codex',
      model: '',
      reasoningEffort: '',
      workspace: '/workspace/demo',
      wakeCommandsVersion: 2,
      wakeCommands: [
        {
          id: 'prefix-ai',
          kind: 'prefix',
          token: '/ai',
          enabled: true,
          agentId: 'codex',
          workspace: '/workspace/demo',
          agentTimeoutSeconds: 7200,
          contextMessages: 10,
          contextScope: 'anchor',
          messageRoute: 'avatar',
          replyMode: 'direct',
          replyInTopic: true,
          replyForwardMode: 'final_only',
          replySignature: ''
        }
      ],
      ...configOverrides
    }
  };
  qc.setQueryData(['lark-avatar-status'], statusData);
  qc.setQueryData(['lark-avatar-config'], configData);
  qc.setQueryData(['lark-config'], { configured: false, listeningDisabled: false, bots: [] });
  qc.setQueryData(['agents'], sampleAgents);
  qc.setQueryData(['system-capabilities'], { directoryPicker: true, workingDirectory: '/workspace/demo' });
  qc.setQueryData(['lark-avatar-inbox'], options.inbox ?? []);
  qc.setQueryData(['lark-avatar-drafts'], options.drafts ?? []);
  qc.setQueryData(['lark-avatar-chats'], []);
  qc.setQueryData(['assistant-state'], { adopted: false, mainSession: null, companion: null, tasks: [] });

  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: qc },
      createElement(
        I18nProvider,
        { locale },
        createElement(
          TooltipProvider,
          null,
          createElement(
            SettingsDeepLinkProvider,
            {
              activeCategory: 'lark-avatar',
              deepLink: { category: 'lark-avatar', subTab: options.subTab ?? 'settings', fieldAnchor: 'emoji-reactions' },
              navigateDeep: () => undefined,
              children: createElement(LarkAvatarPanel)
            }
          )
        )
      )
    )
  );
}

describe('LarkAvatarPanel per-command arrival ack emoji (read receipt)', () => {
  it('removes global ack emoji controls from Basic Settings and renders concrete per-command OnIt controls under wake command tabs in zh-CN & en-US', () => {
    const zhHtml = renderAvatarSettingsPanel('zh-CN', { emojiReactions: true, ackReactionEmoji: undefined });
    // Zero global ack reaction controls in Basic Settings
    expect(zhHtml).not.toContain('data-testid="avatar-ack-reaction-switch"');
    expect(zhHtml).not.toContain('data-testid="avatar-ack-reaction-emoji-picker"');
    expect(zhHtml).not.toContain('data-testid="avatar-ack-reaction-emoji-field"');
    // Per-command ack reaction controls live inside the active wake command tab editor
    expect(zhHtml).toContain('data-testid="wake-command-ack-reaction-prefix-ai"');
    expect(zhHtml).toContain('data-testid="wake-command-ack-reaction-switch-prefix-ai"');
    expect(zhHtml).toContain('data-testid="wake-command-ack-reaction-emoji-picker-prefix-ai"');
    expect(zhHtml).toContain('表情确认（已读回执）');
    expect(zhHtml).toContain('OnIt');
    expect(zhHtml).toContain('在办了 / 收到');
    expect(zhHtml).not.toContain('随机贴表情');
    expect(zhHtml).not.toContain('随机表情');
    expect(zhHtml).not.toContain('2–3');
    expect(zhHtml).not.toContain('2-3 个随机');
    expect(zhHtml).not.toContain('默认 (OnIt)');
    expect(zhHtml).not.toContain('跟随默认');
    expect(zhHtml).not.toContain('跟随全局');
    expect(zhHtml).not.toMatch(/<select(?:\s|>)/i);

    const enHtml = renderAvatarSettingsPanel('en-US', { emojiReactions: true, ackReactionEmoji: undefined });
    expect(enHtml).not.toContain('data-testid="avatar-ack-reaction-switch"');
    expect(enHtml).not.toContain('data-testid="avatar-ack-reaction-emoji-picker"');
    expect(enHtml).toContain('data-testid="wake-command-ack-reaction-prefix-ai"');
    expect(enHtml).toContain('data-testid="wake-command-ack-reaction-switch-prefix-ai"');
    expect(enHtml).toContain('data-testid="wake-command-ack-reaction-emoji-picker-prefix-ai"');
    expect(enHtml).toContain('Ack Emoji (Read Receipt)');
    expect(enHtml).toContain('1 fixed confirmation emoji');
    expect(enHtml).toContain('OnIt');
    expect(enHtml).toContain('On it');
    expect(enHtml).not.toContain('Random Emoji');
    expect(enHtml).not.toContain('2–3 random');
    expect(enHtml).not.toContain('Follow Global');
    expect(enHtml).not.toMatch(/<select(?:\s|>)/i);
    expect(CJK_RE.test(enHtml), `en-US LarkAvatarPanel leaked CJK: ${enHtml}`).toBe(false);
  });

  it('renders independent ack emoji config per wake command (prefix & @self), hydrates legacy global values smoothly, and hides picker when off', () => {
    // 1. Legacy config without per-command fields hydrates from top-level config (defaulting on with OnIt)
    const defaultOnHtml = renderAvatarSettingsPanel('zh-CN', {
      emojiReactions: undefined as unknown as boolean,
      ackReactionEmoji: undefined
    });
    expect(defaultOnHtml).toContain('data-testid="wake-command-ack-reaction-switch-prefix-ai"');
    expect(defaultOnHtml).toContain('data-testid="wake-command-ack-reaction-emoji-picker-prefix-ai"');
    expect(defaultOnHtml).toContain('OnIt');

    // 2. Legacy global off / custom emoji migrates cleanly into concrete command values
    const legacyCustomHtml = renderAvatarSettingsPanel('zh-CN', {
      emojiReactions: true,
      ackReactionEmoji: 'Typing'
    });
    expect(legacyCustomHtml).toContain('data-testid="wake-command-ack-reaction-emoji-picker-prefix-ai"');
    expect(legacyCustomHtml).toContain('Typing');

    const legacyOffHtml = renderAvatarSettingsPanel('zh-CN', {
      emojiReactions: false,
      ackReactionEmoji: 'OnIt'
    });
    expect(legacyOffHtml).toContain('data-testid="wake-command-ack-reaction-switch-prefix-ai"');
    expect(legacyOffHtml).not.toContain('data-testid="wake-command-ack-reaction-emoji-picker-prefix-ai"');

    // 3. Per-command independent rendering in editor: /ask ON with OK vs @self OFF
    const askOnHtml = renderEditor(
      {
        id: 'prefix-ask',
        kind: 'prefix',
        token: '/ask',
        enabled: true,
        emojiReactions: true,
        ackReactionEmoji: 'OK'
      },
      'zh-CN'
    );
    expect(askOnHtml).toContain('data-testid="wake-command-ack-reaction-emoji-picker-prefix-ask"');
    expect(askOnHtml).toContain('OK');

    const mentionOffHtml = renderEditor(
      {
        id: 'mention-self',
        kind: 'mention',
        token: '@self',
        enabled: true,
        emojiReactions: false,
        ackReactionEmoji: 'Typing'
      },
      'zh-CN'
    );
    expect(mentionOffHtml).toContain('data-testid="wake-command-ack-reaction-switch-mention-self"');
    expect(mentionOffHtml).not.toContain('data-testid="wake-command-ack-reaction-emoji-picker-mention-self"');
    expect(mentionOffHtml).toContain('确认表情关');
  });

  it('indexes avatar arrival ack emoji under Wake Rules in Settings Center search without random-emoji copy', () => {
    for (const query of ['OnIt', 'ackReactionEmoji', '确认表情', '表情确认']) {
      const hits = searchSettingsItems(query, { locale: 'zh-CN' });
      const hit = hits.find(item => item.id === 'avatar-emoji-receipt');
      expect(hit, `Expected avatar-emoji-receipt for query "${query}"`).toBeDefined();
      expect(hit?.breadcrumb).toContain('唤醒规则');
      expect(hit?.breadcrumb).not.toContain('分身基础设置');
      expect(hit?.title).not.toContain('随机');
      expect(hit?.description).not.toContain('随机');
    }
    const enHits = searchSettingsItems('ack emoji', { locale: 'en-US' });
    const enHit = enHits.find(item => item.id === 'avatar-emoji-receipt');
    expect(enHit).toBeDefined();
    expect(enHit?.breadcrumb).toContain('Wake Rules');
    expect(enHit?.title).not.toMatch(/random/i);
    expect(enHit?.description).not.toMatch(/random/i);
    expect(CJK_RE.test(`${enHit?.title ?? ''} ${enHit?.description ?? ''} ${enHit?.breadcrumb ?? ''}`)).toBe(false);
  });

  it('orders core Wake Rules above Maintenance & Retention and keeps search metadata free of phantom sender allowlist copy', () => {
    const html = renderAvatarSettingsPanel('zh-CN');
    const basicIdx = html.indexOf('data-testid="avatar-basic-settings-section"');
    const wakeIdx = html.indexOf('data-testid="avatar-wake-rules-section"');
    const maintIdx = html.indexOf('data-testid="avatar-maintenance-section"');
    const retentionIdx = html.indexOf('data-settings-disclosure="avatar-runtime-advanced"');
    const movedIdx = html.indexOf('data-testid="avatar-reaction-moved-card"');
    expect(basicIdx).toBeGreaterThan(-1);
    expect(wakeIdx).toBeGreaterThan(basicIdx);
    expect(maintIdx).toBeGreaterThan(wakeIdx);
    expect(retentionIdx).toBeGreaterThan(wakeIdx);
    expect(movedIdx).toBeGreaterThan(wakeIdx);

    const scopeHit = searchSettingsItems('收消息范围').find(item => item.id === 'avatar-listening-scope');
    expect(scopeHit).toBeDefined();
    expect(scopeHit?.title).not.toContain('白名单');
    expect(scopeHit?.description).not.toContain('发送人');
  });

  it('renders exclusive reactionEmojis picker, promptTemplate, conflict highlight, wake tab emoji preview chips, and bilingual search index', () => {
    const reviewCmd: LarkAvatarWakeCommand = {
      id: 'prefix-review',
      kind: 'prefix',
      token: '/review',
      label: 'Code Review',
      enabled: true,
      reactionEmojis: ['Fire'],
      promptTemplate: 'Review strictly:\n{{content}}',
      agentId: 'claude',
      model: 'claude-sonnet-4-6',
      workspace: '/workspace/claude'
    };

    const zhEditor = renderEditor(reviewCmd, 'zh-CN', {
      reactionEmojisError: '专属触发表情「🔥 Fire」与「/summary」冲突',
      occupiedReactionEmojis: { done: '/summary' }
    });
    expect(zhEditor).toContain('data-validation-field="avatar-wake-reaction-emojis"');
    expect(zhEditor).toContain('data-testid="wake-command-reaction-emojis-prefix-review"');
    expect(zhEditor).toContain('data-testid="wake-command-reaction-emoji-error"');
    expect(zhEditor).toContain('data-testid="wake-command-prompt-template-prefix-review"');
    expect(zhEditor).toContain('专属触发表情（可选）');
    expect(zhEditor).toContain('Fire');
    expect(zhEditor).not.toMatch(/<select(?:\s|>)/i);

    const enEditor = renderEditor(reviewCmd, 'en-US', {
      reactionEmojisError: 'Emoji "Fire" conflicts with "/summary"',
      occupiedReactionEmojis: { done: '/summary' }
    });
    expect(enEditor).toContain('Exclusive Trigger Emojis (Optional)');
    expect(enEditor).toContain('Prompt Template (Optional)');
    expect(enEditor).toContain('data-testid="wake-command-reaction-emoji-error"');
    expect(CJK_RE.test(enEditor), `en-US wake command editor with reactionEmojis leaked CJK: ${enEditor}`).toBe(false);

    // Panel renders emoji preview chip on wake tab & keeps en-US zero-CJK
    const enPanelHtml = renderAvatarSettingsPanel('en-US', {
      wakeCommands: [
        reviewCmd,
        {
          id: 'prefix-summary',
          kind: 'prefix',
          token: '/summary',
          label: 'Summary',
          enabled: true,
          reactionEmojis: ['DONE'],
          agentId: 'codex',
          workspace: '/workspace/demo'
        }
      ]
    });
    expect(enPanelHtml).toContain('data-testid="wake-command-tab-emojis-prefix-review"');
    expect(enPanelHtml).toContain('data-testid="wake-command-tab-emojis-prefix-summary"');
    expect(CJK_RE.test(enPanelHtml), `en-US LarkAvatarPanel with wake reactionEmojis leaked CJK: ${enPanelHtml}`).toBe(false);

    // Settings Center bilingual search finds both avatar & bot emoji command items
    expect(searchSettingsItems('表情指令', { locale: 'zh-CN' }).some(i => i.id === 'avatar-wake-reaction-emojis')).toBe(true);
    expect(searchSettingsItems('表情映射', { locale: 'zh-CN' }).some(i => i.id === 'lark-reaction-emoji-rules')).toBe(true);
    expect(searchSettingsItems('emoji command', { locale: 'en-US' }).some(i => i.id === 'avatar-wake-reaction-emojis')).toBe(true);
    expect(searchSettingsItems('emoji mapping', { locale: 'en-US' }).some(i => i.id === 'lark-reaction-emoji-rules')).toBe(true);
  });

  it('renders wake command matchMode selector with concrete options, contains risk hint, tab badge, hidden for @mention, and zero CJK in en-US (#216)', () => {
    const prefixCmd: LarkAvatarWakeCommand = {
      id: 'prefix-ai',
      kind: 'prefix',
      token: '/ai',
      enabled: true,
      agentId: 'codex',
      workspace: '/workspace/demo'
    };
    const zhPrefix = renderEditor(prefixCmd, 'zh-CN');
    expect(zhPrefix).toContain('data-testid="wake-command-match-mode"');
    expect(zhPrefix).toContain('前缀匹配');
    expect(zhPrefix).toContain('后缀匹配');
    expect(zhPrefix).toContain('任意包含');
    expect(zhPrefix).not.toContain('data-testid="wake-command-match-mode-contains-warning"');
    expect(zhPrefix).not.toContain('前缀匹配（默认）');
    expect(zhPrefix).not.toMatch(/<select(?:\s|>)/i);

    const containsCmd: LarkAvatarWakeCommand = { ...prefixCmd, matchMode: 'contains' };
    const zhContains = renderEditor(containsCmd, 'zh-CN');
    expect(zhContains).toContain('data-testid="wake-command-match-mode-contains-warning"');
    expect(zhContains).toContain('任意位置出现该指令都会触发替身');
    expect(zhContains).not.toMatch(/<select(?:\s|>)/i);

    const enContains = renderEditor(containsCmd, 'en-US');
    expect(enContains).toContain('data-testid="wake-command-match-mode"');
    expect(enContains).toContain('data-testid="wake-command-match-mode-contains-warning"');
    expect(CJK_RE.test(enContains), `en-US contains editor leaked CJK: ${enContains}`).toBe(false);

    // @mention rule hides matchMode selector
    const mentionCmd: LarkAvatarWakeCommand = {
      id: 'mention-self',
      kind: 'mention',
      token: '@self',
      enabled: true,
      agentId: 'codex',
      workspace: '/workspace/demo'
    };
    const zhMention = renderEditor(mentionCmd, 'zh-CN');
    expect(zhMention).not.toContain('data-testid="wake-command-match-mode"');

    // Panel tab shows compact badge for non-prefix matchMode and stays CJK-free in en-US
    const enPanel = renderAvatarSettingsPanel('en-US', {
      wakeCommands: [
        { ...prefixCmd, id: 'prefix-suffix', token: '/end', matchMode: 'suffix' },
        { ...prefixCmd, id: 'prefix-any', token: '/any', matchMode: 'contains' }
      ]
    });
    expect(enPanel).toContain('data-testid="wake-command-tab-mode-prefix-suffix"');
    expect(enPanel).toContain('data-testid="wake-command-tab-mode-prefix-any"');
    expect(CJK_RE.test(enPanel), `en-US panel with matchMode leaked CJK: ${enPanel}`).toBe(false);

    // Settings Center search finds matchMode keywords
    expect(searchSettingsItems('匹配方式', { locale: 'zh-CN' }).some(i => i.id === 'avatar-wake-commands')).toBe(true);
    expect(searchSettingsItems('matchMode', { locale: 'en-US' }).some(i => i.id === 'avatar-wake-commands')).toBe(true);
  });

  it('strips duplicated status prefix when rendering automatic supervision delivery failures and skips', () => {
    const renderDraft = (draft: LarkAvatarDraft, locale: 'zh-CN' | 'en-US' = 'zh-CN') =>
      renderToStaticMarkup(
        createElement(
          I18nProvider,
          { locale },
          createElement(DraftBlock, {
            draft,
            body: draft.body,
            onBody: () => undefined,
            onSend: () => undefined,
            onDiscard: () => undefined,
            sending: false,
            discarding: false
          })
        )
      );

    const failedHtml = renderDraft({
      id: 'draft_auto_fail',
      target: 'oc_group',
      threadKey: 'lark:oc_group',
      body: '',
      state: 'failed',
      automatic: true,
      attempts: 1,
      lastError: '投递失败：原消息或话题已不可用。',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:01.000Z'
    });
    expect(failedHtml).toContain('投递失败 · 原消息或话题已不可用。');
    expect(failedHtml).not.toContain('投递失败 · 投递失败');

    const skippedHtml = renderDraft({
      id: 'draft_auto_skip',
      target: 'oc_group',
      threadKey: 'lark:oc_group',
      body: '',
      state: 'skipped',
      automatic: true,
      attempts: 0,
      lastError: '未发送：已关闭分身回复。',
      createdAt: '2026-01-01T00:00:02.000Z',
      updatedAt: '2026-01-01T00:00:03.000Z'
    });
    expect(skippedHtml).toContain('未发送 · 已关闭分身回复。');
    expect(skippedHtml).not.toContain('未发送 · 未发送');

    const pendingHtml = renderDraft({
      id: 'draft_auto_pending',
      target: 'oc_group',
      threadKey: 'lark:oc_group',
      body: '',
      state: 'pending',
      automatic: true,
      attempts: 0,
      createdAt: '2026-01-01T00:00:04.000Z',
      updatedAt: '2026-01-01T00:00:05.000Z'
    });
    expect(pendingHtml).toContain('送达未确认');
  });
});
